// wa-history-copy: the ONLY program that opens WhatsApp Desktop's own database.
//
// Why it exists (the first user's "stop this popup bro"): macOS shows "<program> would like to
// access data from other apps" (TCC service kTCCServiceSystemPolicyAppData) when a program
// opens another app's container, and an Allow lasts only as long as the asking process lives.
// Apple DTS: "it only persists for the lifetime of the calling process. There's no way to grant
// this privilege persistently" (developer.apple.com/forums/thread/808923). macOS holds the
// *responsible* process to account, which for anything the bridge spawned is the bridge, so
// every bridge restart (6 in 3 days on the first Mac; the watchdog restarts it by itself) meant a new pop-up.
//
// So the bridge no longer touches WhatsApp's folder at all. This small program runs as its own
// launchd agent (its own responsible process, restarts only when the Mac does), keeps running,
// and makes the consistent copy when the bridge asks over a local socket.
//   - Without anything from him: one pop-up per Mac login, shown at login, named wa-history-copy.
//   - With Full Disk Access given once to this one file: no pop-up, ever (macOS checks Full
//     Disk Access first and never asks). That is why this is a tiny single-purpose binary and
//     not node: the grant covers "copy WhatsApp's chat database into the bridge's folder" and
//     nothing else. The paths are compiled in and it takes no arguments, the copy folder must
//     be a real folder of his (never a link), and the build is signed with the hardened runtime
//     (scripts/history-helper.sh) so no other program can load code into it: nothing else on
//     the Mac can borrow its access or point it at another file. Setup builds it on each Mac:
//     the state folder is compiled in (WA_STATE_DIR, default ~/.claude/channels/whatsapp under
//     the home folder from the user database).
//
// No-pop-up mode: while the file <state>/history-helper.no-popup exists, this program opens
// WhatsApp's data ONLY when Full Disk Access is on. Without it, it answers "needsFda" and never
// touches the folder, so it cannot put a pop-up on his screen at all (scripts/history-helper.sh
// install sets this; `install --allow-popup` removes it).
//
// Protocol (unix socket, one request per connection, one JSON line back):
//   copy <previous stamp>\n   → {"stamp":…,"tmp":…} | {"stamp":…,"unchanged":true} | {"missing":true} | {"error":…,"denied"?:true,"needsFda"?:true}
//   media <path>\n            → {"path":…} | {"missing":true} | {"tooBig":true} | {"error":…,"denied"?:true,"needsFda"?:true}
//                               one photo/video/voice note/document file, given by its path as WhatsApp's
//                               database stores it (ZMEDIALOCALPATH, e.g. "Media/<chat>/a/b/<name>.jpg"),
//                               copied into the copy folder as "media-<name>". Only files under WhatsApp's
//                               own Message/Media folder: nothing else can be read through this.
//   status\n                  → {"ok":true}
// Every answer also carries "pid" and "fda" (true = Full Disk Access is on: no pop-up can come).
//
// Build: scripts/history-helper.sh build   (test build with -DWA_TEST_PATHS takes its paths
// from argv so tests use a stand-in database; that build is never installed.)

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <sqlite3.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

// How long a waiting helper runs before it restarts to look for Full Disk Access again. Longer
// than the launchd ThrottleInterval (60 s), so launchd starts the fresh copy at once.
#ifndef FDA_RECHECK_SECS
#define FDA_RECHECK_SECS 90
#endif

// The longest one copy or media request may run (14 Nov 2026). The work runs in a child process;
// past this the child is stopped and the asker gets a plain error at once, so one stuck read of
// WhatsApp's files can never leave the helper silent for everyone (it did on 14 Nov, 17:01-17:08 IST:
// the bridge gave up after 20 s, and even "status" got no answer). Below the bridge's 20 s on purpose.
#ifndef JOB_DEADLINE_SECS
#define JOB_DEADLINE_SECS 15
#endif
// Jobs that take longer than this are written to the log with their time, so a slow spell is visible.
#define JOB_SLOW_MS 3000
#define MAX_PENDING 32

static char SRC[PATH_MAX], SOCK[PATH_MAX], TMP[PATH_MAX], FDA_PROBE[PATH_MAX], NO_POPUP[PATH_MAX];
static time_t started_at;
static int waiting_for_fda; // set when a request was refused in no-pop-up mode
static int phase_fd = -1;   // in a job's child: where it reports what it is doing ("P<phase>" lines)

/** In a job's child: tells the helper what the job is doing now (it is logged if the job gets stuck). */
static void phase(const char *what) {
  if (phase_fd < 0) return;
  char buf[160];
  int len = snprintf(buf, sizeof buf, "P%s\n", what);
  if (len > 0) (void)!write(phase_fd, buf, (size_t)len);
}

static void logline(const char *what, const char *detail) {
  char ts[32];
  time_t now = time(NULL);
  strftime(ts, sizeof ts, "%Y-%m-%dT%H:%M:%SZ", gmtime(&now));
  fprintf(stderr, "%s %s%s%s\n", ts, what, detail && *detail ? ": " : "", detail ? detail : "");
  fflush(stderr);
}

static void die(const char *what, const char *detail) {
  logline(what, detail);
  exit(1);
}

static void set_paths(int argc, char **argv) {
#ifdef WA_TEST_PATHS
  if (argc < 6) die("usage", "wa-history-copy <source> <socket> <tmp> <fda probe file> <no-pop-up file>");
  snprintf(SRC, sizeof SRC, "%s", argv[1]);
  snprintf(SOCK, sizeof SOCK, "%s", argv[2]);
  snprintf(TMP, sizeof TMP, "%s", argv[3]);
  snprintf(FDA_PROBE, sizeof FDA_PROBE, "%s", argv[4]);
  snprintf(NO_POPUP, sizeof NO_POPUP, "%s", argv[5]);
#else
  (void)argv;
  // Keep this refusal first: the tests run the installed build WITH an argument, relying on it
  // to stop before anything is opened.
  if (argc > 1) die("refused", "this program takes no arguments (its paths are fixed)");
  // The real home folder from the user database, never $HOME: nothing can redirect it.
  struct passwd *pw = getpwuid(getuid());
  if (!pw || !pw->pw_dir) die("no home folder", "");
  const char *h = pw->pw_dir;
  // The bridge's state folder: compiled in by setup when it is not the default one.
  char state[PATH_MAX];
#ifdef WA_STATE_DIR
  snprintf(state, sizeof state, "%s", WA_STATE_DIR);
  if (state[0] != '/') die("refused", "WA_STATE_DIR must be an absolute path");
#elif defined(WA_STATE_REL)
  // the prebuilt helper (built in the release, the same file on every Mac): the install folder under the real home
  // folder, e.g. ".alfred/state" (fresh-Mac run, 12 Dec 2026: Apple's tools need ~19 GB free, so nothing compiles on her Mac)
  if (WA_STATE_REL[0] == '/' || strstr(WA_STATE_REL, "..")) die("refused", "WA_STATE_REL must be a plain folder under home");
  snprintf(state, sizeof state, "%s/%s", h, WA_STATE_REL);
#else
  snprintf(state, sizeof state, "%s/.claude/channels/whatsapp", h);
#endif
  snprintf(SRC, sizeof SRC, "%s/Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite", h);
  snprintf(SOCK, sizeof SOCK, "%s/history-helper.sock", state);
  snprintf(TMP, sizeof TMP, "%s/history-copy/ChatStorage.sqlite.new", state);
  // Readable only with Full Disk Access; without it macOS refuses silently (this never prompts).
  snprintf(FDA_PROBE, sizeof FDA_PROBE, "%s/Library/Application Support/com.apple.TCC/TCC.db", h);
  snprintf(NO_POPUP, sizeof NO_POPUP, "%s/history-helper.no-popup", state);
#endif
}

static int has_fda(void) {
  int fd = open(FDA_PROBE, O_RDONLY);
  if (fd < 0) return 0;
  close(fd);
  return 1;
}

/** May we open WhatsApp's data? Always with Full Disk Access; without it only when a pop-up is acceptable. */
static int may_touch(void) {
  if (has_fda()) return 1;
  // Only a clearly absent file means "a pop-up is acceptable"; any other answer stays on the safe side.
  return access(NO_POPUP, F_OK) != 0 && errno == ENOENT;
}

/** Makes a string safe inside JSON quotes. */
static void clean(char *s) {
  for (; *s; s++) if (*s == '"' || *s == '\\' || (unsigned char)*s < 0x20) *s = ' ';
}

static void answer_error(char *out, size_t n, const char *what, const char *detail, int denied) {
  char msg[400];
  snprintf(msg, sizeof msg, "%s%s%s", what, detail && *detail ? ": " : "", detail ? detail : "");
  clean(msg);
  snprintf(out, n, "{\"error\":\"%s\"%s", msg, denied ? ",\"denied\":true" : "");
}

/**
 * Moves into the copy folder and returns the copy's file name inside it, or NULL (reason in why).
 * The folder must be a real directory owned by this user, never a link: with Full Disk Access on,
 * a link planted there must not make this program write or delete anywhere else. Everything after
 * this uses the bare file name inside the folder we are standing in.
 */
static const char *enter_copy_folder(char *why, size_t n) {
  static char dir[PATH_MAX];
  snprintf(dir, sizeof dir, "%s", TMP);
  char *slash = strrchr(dir, '/');
  if (!slash || !slash[1]) { snprintf(why, n, "bad copy path"); return NULL; }
  *slash = 0;
  mkdir(dir, 0700);
  int fd = open(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  struct stat st;
  if (fd < 0 || fstat(fd, &st) != 0 || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || fchdir(fd) != 0) {
    snprintf(why, n, "the copy folder is not a real folder of this user (%s)", fd < 0 ? strerror(errno) : "wrong owner or kind");
    if (fd >= 0) close(fd);
    return NULL;
  }
  close(fd);
  return slash + 1;
}

/** Writes the opening of the JSON answer (no closing brace) into out. */
static void do_copy(const char *prev, char *out, size_t n) {
  struct stat a, w;
  phase("checking Full Disk Access");
  if (!may_touch()) {
    snprintf(out, n, "{\"error\":\"no-pop-up mode: waiting for Full Disk Access\",\"needsFda\":true");
    waiting_for_fda = 1;
    return;
  }
  phase("looking at WhatsApp's database file");
  if (stat(SRC, &a) != 0) {
    if (errno == ENOENT) { snprintf(out, n, "{\"missing\":true"); return; }
    answer_error(out, n, "macOS did not let wa-history-copy open WhatsApp's data", strerror(errno), errno == EPERM || errno == EACCES);
    return;
  }
  char wal[PATH_MAX + 8];
  snprintf(wal, sizeof wal, "%s-wal", SRC);
  int has_wal = stat(wal, &w) == 0;
  char stamp[96];
  snprintf(stamp, sizeof stamp, "%lld.%09ld:%lld.%09ld",
    (long long)a.st_mtimespec.tv_sec, a.st_mtimespec.tv_nsec,
    has_wal ? (long long)w.st_mtimespec.tv_sec : 0LL, has_wal ? w.st_mtimespec.tv_nsec : 0L);
  if (prev[0] && strcmp(prev, stamp) == 0) {
    snprintf(out, n, "{\"stamp\":\"%s\",\"unchanged\":true", stamp);
    return;
  }

  char reason[200];
  phase("preparing the copy folder");
  const char *name = enter_copy_folder(reason, sizeof reason);
  if (!name) { answer_error(out, n, "could not copy WhatsApp's database", reason, 0); logline("copy refused", reason); return; }
  char side[NAME_MAX + 16];
  unlink(name); // unlink removes a link itself, never what it points at
  snprintf(side, sizeof side, "%s-journal", name); unlink(side);
  snprintf(side, sizeof side, "%s-wal", name); unlink(side);
  snprintf(side, sizeof side, "%s-shm", name); unlink(side);

  // SQLite's online backup from a read-only connection: consistent even while WhatsApp writes.
  sqlite3 *s = NULL, *d = NULL;
  sqlite3_backup *bk = NULL;
  phase("opening WhatsApp's database");
  int rc = sqlite3_open_v2(SRC, &s, SQLITE_OPEN_READONLY, NULL);
  if (rc == SQLITE_OK) {
    sqlite3_busy_timeout(s, 1500);
    // NOFOLLOW: a link planted under the copy's name is refused, not written through.
    rc = sqlite3_open_v2(name, &d, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOFOLLOW, NULL);
  }
  const char *why = NULL;
  if (rc != SQLITE_OK) {
    why = sqlite3_errmsg(d ? d : s);
  } else if (!(bk = sqlite3_backup_init(d, "main", s, "main"))) {
    why = sqlite3_errmsg(d);
    rc = SQLITE_ERROR;
  } else {
    phase("copying WhatsApp's database");
    for (int tries = 0; ; tries++) {
      rc = sqlite3_backup_step(bk, -1);
      // Retries stay well inside JOB_DEADLINE_SECS; past it the job is stopped anyway.
      if ((rc == SQLITE_BUSY || rc == SQLITE_LOCKED) && tries < 5) { phase("copying: WhatsApp's database is busy, retrying"); sqlite3_sleep(250); continue; }
      break;
    }
    phase("finishing the copy");
    int fin = sqlite3_backup_finish(bk);
    if (rc == SQLITE_DONE) rc = fin;
    if (rc != SQLITE_OK) why = sqlite3_errmsg(d);
  }
  if (rc != SQLITE_OK) {
    // "authorization denied" / "unable to open" from the source = macOS refused the file.
    int sys = s ? sqlite3_system_errno(s) : 0;
    answer_error(out, n, "could not copy WhatsApp's database", why ? why : "unknown", sys == EPERM || sys == EACCES);
    logline("copy failed", why ? why : "unknown");
  }
  if (d) sqlite3_close(d);
  if (s) sqlite3_close(s);
  if (rc != SQLITE_OK) { unlink(name); return; }
  char tmp[PATH_MAX];
  snprintf(tmp, sizeof tmp, "%s", TMP);
  clean(tmp);
  snprintf(out, n, "{\"stamp\":\"%s\",\"tmp\":\"%s\"", stamp, tmp);
}

#define MEDIA_MAX_BYTES (100LL * 1024 * 1024)

/** A media path as WhatsApp's database stores it: relative, no "..", plain characters only. */
static int media_path_ok(const char *rel) {
  size_t n = strlen(rel);
  if (n == 0 || n > 512 || rel[0] == '/') return 0;
  for (const char *p = rel; *p; p++) {
    unsigned char c = (unsigned char)*p;
    if (!(c == '/' || c == '.' || c == '-' || c == '_' || c == '@' || c == '+' || c == ' '
          || (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'))) return 0;
  }
  for (const char *p = rel; (p = strstr(p, "..")); p++) {
    int starts = p == rel || p[-1] == '/', ends = p[2] == 0 || p[2] == '/';
    if (starts && ends) return 0;
  }
  return 1;
}

/** Writes the opening of the JSON answer (no closing brace) into out. */
static void do_media(const char *rel, char *out, size_t n) {
  if (!may_touch()) {
    snprintf(out, n, "{\"error\":\"no-pop-up mode: waiting for Full Disk Access\",\"needsFda\":true");
    waiting_for_fda = 1;
    return;
  }
  if (!media_path_ok(rel)) { answer_error(out, n, "not a WhatsApp media path", "", 0); return; }
  phase("finding the file");

  // WhatsApp's folder = the folder ChatStorage.sqlite is in. Files must resolve (links followed)
  // to somewhere inside its Message/Media folder.
  char base[PATH_MAX], media_root[PATH_MAX], real_root[PATH_MAX];
  snprintf(base, sizeof base, "%s", SRC);
  char *slash = strrchr(base, '/');
  if (!slash) { answer_error(out, n, "bad source path", "", 0); return; }
  *slash = 0;
  snprintf(media_root, sizeof media_root, "%s/Message/Media", base);
  if (!realpath(media_root, real_root)) {
    if (errno == ENOENT) { snprintf(out, n, "{\"missing\":true"); return; }
    answer_error(out, n, "macOS did not let wa-history-copy open WhatsApp's media", strerror(errno), errno == EPERM || errno == EACCES);
    return;
  }
  // The database stores "Media/…" (relative to Message/); accept "Message/Media/…" too.
  char cand[2][PATH_MAX + 600], real[PATH_MAX];
  snprintf(cand[0], sizeof cand[0], "%s/Message/%s", base, rel);
  snprintf(cand[1], sizeof cand[1], "%s/%s", base, rel);
  int found = 0, err = ENOENT;
  size_t rl = strlen(real_root);
  for (int i = 0; i < 2 && !found; i++) {
    if (!realpath(cand[i], real)) { if (errno != ENOENT && errno != ENOTDIR) err = errno; continue; }
    if (strncmp(real, real_root, rl) == 0 && real[rl] == '/') found = 1;
  }
  if (!found) {
    if (err == ENOENT) { snprintf(out, n, "{\"missing\":true"); return; }
    answer_error(out, n, "macOS did not let wa-history-copy open the file", strerror(err), err == EPERM || err == EACCES);
    return;
  }

  phase("opening the file");
  int in = open(real, O_RDONLY | O_NOFOLLOW);
  struct stat st;
  if (in < 0 || fstat(in, &st) != 0 || !S_ISREG(st.st_mode)) {
    int e = errno;
    if (in >= 0) close(in);
    answer_error(out, n, "could not open the file", in < 0 ? strerror(e) : "not a regular file", in < 0 && (e == EPERM || e == EACCES));
    return;
  }
  if (st.st_size > MEDIA_MAX_BYTES) { close(in); snprintf(out, n, "{\"tooBig\":true"); return; }

  char reason[200];
  if (!enter_copy_folder(reason, sizeof reason)) { close(in); answer_error(out, n, "could not copy the file", reason, 0); return; }
  const char *leaf = strrchr(real, '/') + 1; // real is under real_root, so it has a slash
  // Two files with the same last name must not share a copy (or a transcript): the name carries a
  // hash of the file's whole location (FNV-1a), and a short piece of its own name.
  unsigned long long hash = 0xcbf29ce484222325ULL; // FNV-1a offset basis
  for (const char *p = real + rl; *p; p++) { hash ^= (unsigned char)*p; hash *= 0x100000001b3ULL; }
  char name[NAME_MAX + 1], part[NAME_MAX + 16];
  snprintf(name, sizeof name, "media-%016llx-%.100s", hash, leaf);
  for (char *p = name; *p; p++) if (!(*p == '.' || *p == '-' || *p == '_' || (*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z'))) *p = '_';
  snprintf(part, sizeof part, "%s.part", name);
  unlink(part); // unlink removes a link itself, never what it points at
  int o = open(part, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  if (o < 0) { int e = errno; close(in); answer_error(out, n, "could not write the copy", strerror(e), 0); return; }
  phase("copying the file");
  char buf[65536];
  ssize_t r;
  int ok = 1;
  while ((r = read(in, buf, sizeof buf)) > 0) {
    for (ssize_t w = 0; w < r; ) {
      ssize_t k = write(o, buf + w, (size_t)(r - w));
      if (k <= 0) { ok = 0; break; }
      w += k;
    }
    if (!ok) break;
  }
  if (r < 0) ok = 0;
  close(in);
  if (close(o) != 0) ok = 0;
  if (!ok || rename(part, name) != 0) { unlink(part); answer_error(out, n, "could not copy the file", strerror(errno), 0); return; }

  char dir[PATH_MAX];
  snprintf(dir, sizeof dir, "%s", TMP);
  *strrchr(dir, '/') = 0; // enter_copy_folder checked TMP has a slash
  char path[PATH_MAX + NAME_MAX + 2];
  snprintf(path, sizeof path, "%s/%s", dir, name);
  clean(path);
  snprintf(out, n, "{\"path\":\"%s\"", path);
}

/** Reads one line (without the newline). Returns 0 on a usable line. */
static int read_line(int fd, char *buf, size_t n) {
  size_t len = 0;
  while (len + 1 < n) {
    char c;
    ssize_t r = recv(fd, &c, 1, 0);
    if (r <= 0) return -1;
    if (c == '\n') { buf[len] = 0; return 0; }
    buf[len++] = c;
  }
  return -1;
}

static long long now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (long long)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

/** Sends one answer (body = the JSON opening, no closing brace) and closes the connection. */
static void answer(int c, const char *body) {
  char out[2 * PATH_MAX + 900];
  int len = snprintf(out, sizeof out, "%s,\"pid\":%d,\"fda\":%s}\n", body, (int)getpid(), has_fda() ? "true" : "false");
  if (len > 0) (void)!write(c, out, (size_t)len);
  close(c);
}

/** Has the asker hung up (gave up waiting)? Then its request is skipped, not done for nobody. */
static int gone(int c) {
  char peek;
  return recv(c, &peek, 1, MSG_PEEK | MSG_DONTWAIT) == 0;
}

// Requests wait here in order; one job (copy or media) runs at a time, in a child process, so the
// helper itself is always free to answer "status" and to stop a job that runs past its deadline.
static struct { int fd; char line[1024]; } pending[MAX_PENDING];
static int npending;
static struct {
  pid_t pid; int client, rd; long long started; char what[16];
  char phase[160]; char buf[2 * PATH_MAX + 900]; size_t len;
} job = { .pid = -1 };
// A stopped job whose process has not ended yet (it can sit in a disk read macOS will not interrupt).
// No new job starts until it is gone (it may still write into the copy folder); status still answers.
static pid_t stopping = -1;
static long long stopping_since;
static int stopping_logged;
static int lock_fd = -1;

/** Collects the stopped job's process if it has ended. Never waits. */
static void reap_stopping(void) {
  if (stopping < 0) return;
  int st;
  pid_t r = waitpid(stopping, &st, WNOHANG);
  if (r == stopping || (r < 0 && errno == ECHILD)) {
    if (stopping_logged) logline("the stopped job has ended", "");
    stopping = -1;
    return;
  }
  if (!stopping_logged && now_ms() - stopping_since >= 60000) {
    logline("a stopped job has not ended after 60 s (stuck inside macOS): copies wait for it, status still answers", "");
    stopping_logged = 1;
  }
}

static void start_job(int ls) {
  while (job.pid < 0 && stopping < 0 && npending > 0) {
    int c = pending[0].fd;
    char line[1024];
    snprintf(line, sizeof line, "%s", pending[0].line);
    memmove(&pending[0], &pending[1], (size_t)(--npending) * sizeof pending[0]);
    if (gone(c)) { close(c); continue; }
    int p[2];
    if (pipe(p) != 0) { char b[300]; answer_error(b, sizeof b, "the history helper could not start the job", strerror(errno), 0); answer(c, b); continue; }
    pid_t pid = fork();
    if (pid < 0) { char b[300]; answer_error(b, sizeof b, "the history helper could not start the job", strerror(errno), 0); answer(c, b); close(p[0]); close(p[1]); continue; }
    if (pid == 0) {
      // The job. It still counts as the helper to macOS (same responsible process), so Full Disk
      // Access applies. The helper runs as a launchd Background job, whose disk reads macOS slows
      // right down while anything else is busy on the disk; he is waiting on this one, so the job
      // asks for normal priority (if macOS refuses, it simply runs as before).
      close(ls); close(c); close(p[0]);
      if (lock_fd >= 0) close(lock_fd); // the one-instance lock belongs to the helper, not to a job that may outlive it
      for (int i = 0; i < npending; i++) close(pending[i].fd);
      setpriority(PRIO_DARWIN_PROCESS, 0, 0);
      setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS, IOPOL_IMPORTANT);
      phase_fd = p[1];
      char body[2 * PATH_MAX + 600];
      if (strncmp(line, "copy", 4) == 0) do_copy(line[4] ? line + 5 : "", body, sizeof body);
      else do_media(line + 6, body, sizeof body);
      char out[sizeof body + 8];
      int len = snprintf(out, sizeof out, "R%c%s\n", waiting_for_fda ? 'W' : '-', body);
      if (len > 0) (void)!write(p[1], out, (size_t)len);
      _exit(0);
    }
    close(p[1]);
    fcntl(p[0], F_SETFL, O_NONBLOCK);
    job.pid = pid; job.client = c; job.rd = p[0]; job.started = now_ms(); job.len = 0;
    snprintf(job.what, sizeof job.what, "%s", strncmp(line, "copy", 4) == 0 ? "copy" : "media");
    snprintf(job.phase, sizeof job.phase, "starting");
  }
}

/** Reads whatever the job has written so far (never waits); phase lines update job.phase. */
static ssize_t drain_job(void) {
  ssize_t r;
  while ((r = read(job.rd, job.buf + job.len, sizeof job.buf - 1 - job.len)) > 0) {
    job.len += (size_t)r;
    // Phase lines ("P…") update what the job is doing and are dropped, so the buffer never fills
    // up; the answer line ("R…") stays for end_job.
    char *nl;
    while (job.len > 0 && job.buf[0] == 'P' && (nl = memchr(job.buf, '\n', job.len))) {
      size_t pl = (size_t)(nl - job.buf - 1);
      if (pl >= sizeof job.phase) pl = sizeof job.phase - 1;
      memcpy(job.phase, job.buf + 1, pl);
      job.phase[pl] = 0;
      size_t used = (size_t)(nl + 1 - job.buf);
      memmove(job.buf, nl + 1, job.len - used);
      job.len -= used;
    }
    if (job.len >= sizeof job.buf - 1) break;
  }
  return r;
}

/**
 * The job's child ended, or ran past its deadline (stop = 1): answer its asker now. Never waits for
 * the process: one that is stuck in a read macOS will not interrupt dies only when that read
 * returns, and waiting for it here would silence the helper again. Returns 1 when the job was
 * waiting for Full Disk Access.
 */
static int end_job(int stop) {
  int st, waiting = 0;
  if (stop) drain_job(); // an answer that came in just before the deadline still counts
  long long ms = now_ms() - job.started;
  char *r = NULL;
  for (char *l = job.buf; l < job.buf + job.len; ) {
    char *nl = memchr(l, '\n', (size_t)(job.buf + job.len - l));
    if (!nl) break;
    *nl = 0;
    if (l[0] == 'R' && l[1]) r = l;
    l = nl + 1;
  }
  if (stop) kill(job.pid, SIGKILL);
  pid_t w;
  // A job that closed its pipe is exiting: give it a moment (at most ~0.1 s) to be gone.
  for (int i = 0; ; i++) {
    w = waitpid(job.pid, &st, WNOHANG);
    if (w < 0 && errno == EINTR) continue;
    if (w != 0 || stop || i >= 50) break;
    usleep(2000);
  }
  if (w == 0) { stopping = job.pid; stopping_since = now_ms(); stopping_logged = 0; }
  char msg[400], body[2 * PATH_MAX + 700];
  if (r) {
    waiting = r[1] == 'W';
    snprintf(body, sizeof body, "%s", r + 2);
    if (ms >= JOB_SLOW_MS) { snprintf(msg, sizeof msg, "%s took %lld ms", job.what, ms); logline("slow job", msg); }
  } else if (stop) {
    snprintf(msg, sizeof msg, "%s stopped after %lld ms, stuck while: %s", job.what, ms, job.phase);
    logline("job stuck", msg);
    snprintf(msg, sizeof msg, "the %s of WhatsApp's data did not finish within %d s (stuck while: %s), so the helper stopped it",
      job.what, JOB_DEADLINE_SECS, job.phase);
    clean(msg);
    snprintf(body, sizeof body, "{\"error\":\"%s\",\"slow\":true", msg);
  } else {
    snprintf(msg, sizeof msg, "%s ended without an answer after %lld ms, while: %s", job.what, ms, job.phase);
    logline("job failed", msg);
    clean(msg);
    snprintf(body, sizeof body, "{\"error\":\"the history helper's %s %s\"", job.what, msg + strlen(job.what) + 1);
  }
  answer(job.client, body);
  close(job.rd);
  job.pid = -1;
  return waiting;
}

static void take_request(int ls) {
  int c = accept(ls, NULL, NULL);
  if (c < 0) return;
  struct timeval rt = { 2, 0 }, st = { 5, 0 };
  setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &rt, sizeof rt);
  setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, &st, sizeof st);
  uid_t uid; gid_t gid;
  char line[1024], body[600];
  if (getpeereid(c, &uid, &gid) != 0 || uid != getuid() || read_line(c, line, sizeof line) != 0
      // The asker gave up (timed out while a pop-up was waiting): skip the stale request.
      || gone(c)) {
    close(c);
    return;
  }
  if (strcmp(line, "status") == 0) {
    // Always answered at once, also while a job runs: says what the helper is busy with.
    if (stopping > 0) {
      snprintf(body, sizeof body, "{\"ok\":true,\"busyMs\":%lld,\"busyWith\":\"waiting for a stopped job to end (stuck inside macOS)\",\"queued\":%d", now_ms() - stopping_since, npending);
    } else if (job.pid > 0) {
      char ph[160];
      snprintf(ph, sizeof ph, "%s", job.phase);
      clean(ph);
      snprintf(body, sizeof body, "{\"ok\":true,\"busyMs\":%lld,\"busyWith\":\"%s: %s\",\"queued\":%d", now_ms() - job.started, job.what, ph, npending);
    } else snprintf(body, sizeof body, "{\"ok\":true,\"queued\":%d", npending);
    answer(c, body);
  } else if ((strncmp(line, "copy", 4) == 0 && (line[4] == ' ' || line[4] == 0)) || strncmp(line, "media ", 6) == 0) {
    if (stopping > 0 && now_ms() - stopping_since >= 2000) {
      // A stopped job is still stuck inside macOS: say so now instead of keeping the asker waiting.
      snprintf(body, sizeof body, "{\"error\":\"an earlier read of WhatsApp's data is still stuck inside macOS (%lld s), so nothing new can be read yet\",\"slow\":true", (now_ms() - stopping_since) / 1000);
      answer(c, body);
      return;
    }
    if (npending >= MAX_PENDING) { answer_error(body, sizeof body, "the history helper is busy; ask again in a moment", "", 0); answer(c, body); return; }
    pending[npending].fd = c;
    snprintf(pending[npending].line, sizeof pending[npending].line, "%s", line);
    npending++;
  } else {
    answer_error(body, sizeof body, "unknown request", "", 0);
    answer(c, body);
  }
}

static void run_loop(int ls) {
  for (;;) {
    reap_stopping();
    start_job(ls);
    struct pollfd fds[2] = { { .fd = ls, .events = POLLIN }, { .fd = job.pid > 0 ? job.rd : -1, .events = POLLIN } };
    int wait_ms = stopping > 0 ? 1000 : -1;
    if (job.pid > 0) {
      long long left = job.started + JOB_DEADLINE_SECS * 1000LL - now_ms();
      wait_ms = left < 0 ? 0 : (int)left;
    }
    int n = poll(fds, 2, wait_ms);
    if (n < 0) { if (errno != EINTR) sleep(1); continue; }
    if (job.pid > 0 && (fds[1].revents & (POLLIN | POLLHUP | POLLERR))) {
      ssize_t r = drain_job();
      if (job.len >= sizeof job.buf - 1) end_job(1); // an answer this long is not ours: stop the job
      else if (r == 0) {
        int waiting = end_job(0);
        // macOS may apply a new Full Disk Access switch only to a newly started process. While we
        // wait for it (no-pop-up mode: there is no Allow to lose), step aside now and then so launchd
        // starts a fresh copy that sees the switch; nobody has to restart anything by hand.
        if (waiting && time(NULL) - started_at >= FDA_RECHECK_SECS) {
          logline("still no Full Disk Access: restarting to look again", "");
          exit(0);
        }
      }
    }
    if (job.pid > 0 && now_ms() - job.started >= JOB_DEADLINE_SECS * 1000LL) end_job(1);
    if (fds[0].revents & POLLIN) take_request(ls);
  }
}

int main(int argc, char **argv) {
  set_paths(argc, argv);
  started_at = time(NULL);
  signal(SIGPIPE, SIG_IGN);
  umask(077);

  // One instance only: a second copy would take the socket away from the one holding the Allow.
  char lock[PATH_MAX + 8];
  snprintf(lock, sizeof lock, "%s.lock", SOCK);
  lock_fd = open(lock, O_CREAT | O_RDWR, 0600);
  if (lock_fd < 0) die("cannot open the lock file", strerror(errno));
  if (flock(lock_fd, LOCK_EX | LOCK_NB) != 0) die("already running", "");

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  if (strlen(SOCK) >= sizeof addr.sun_path) die("socket path too long", SOCK);
  strcpy(addr.sun_path, SOCK);
  unlink(SOCK);
  int ls = socket(AF_UNIX, SOCK_STREAM, 0);
  if (ls < 0 || bind(ls, (struct sockaddr *)&addr, sizeof addr) != 0 || listen(ls, 128) != 0)
    die("cannot listen on the socket", strerror(errno));
  chmod(SOCK, 0600);

  char pidtxt[32];
  snprintf(pidtxt, sizeof pidtxt, "pid %d", (int)getpid());
  logline("started", pidtxt);
  logline(has_fda() ? "Full Disk Access is on: macOS will never ask"
    : may_touch() ? "no Full Disk Access: macOS asks once now (Allow lasts until this program restarts)"
    : "no Full Disk Access, no-pop-up mode: WhatsApp's data stays untouched until Full Disk Access is on", "");

  // Touch WhatsApp's data now, while the socket is already listening: if macOS wants an
  // Allow, the pop-up shows at login (when he is at the Mac), not hours later mid-chat.
  // Requests that arrive meanwhile wait in the queue and the bridge times them out.
  // With Full Disk Access no pop-up can come, so there is nothing to bring forward: skip it, so a
  // slow first read can never hold up the helper before it answers anything (14 Nov 2026).
  if (has_fda()) logline("ready", "");
  else if (may_touch()) {
    int fd = open(SRC, O_RDONLY);
    if (fd >= 0) { close(fd); logline("WhatsApp's data is readable", ""); }
    else logline("WhatsApp's data is not readable", strerror(errno));
  }

  run_loop(ls);
}
