// disclaim-spawn — launch speech-helper as its own TCC-responsible process.
// macOS TCC validates the *responsible* process's Info.plist for privacy usage strings.
// Without disclaim, the helper inherits responsibility from the outer GUI app (Terminal /
// agent host) which lacks NSSpeechRecognitionUsageDescription -> TCC SIGABRTs the helper.
// Chromium uses responsibility_spawnattrs_setdisclaim() for its own helpers; same idea here.
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <errno.h>
#include <sys/wait.h>
#include <unistd.h>

extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attr, int disclaim);
extern char **environ;

int main(int argc, char **argv) {
    const char *target = getenv("SPEECH_HELPER_BIN");
    int arg0 = 1;
    if (!target || !*target) {
        if (argc < 2) { fprintf(stderr, "usage: disclaim-spawn <path> [args...]\n"); return 64; }
        target = argv[1];
        arg0 = 1; // argv[1] is the program path, also used as argv[0]
    } else {
        arg0 = 0; // argv[0] is the launcher's own name; pass it as the helper's argv[0]
    }
    posix_spawnattr_t attr;
    int rc = posix_spawnattr_init(&attr);
    if (rc != 0) { fprintf(stderr, "disclaim-spawn: attr_init failed %d\n", rc); return 70; }
    responsibility_spawnattrs_setdisclaim(&attr, 1);
    char *child_argv[256];
    int n = 0;
    child_argv[n++] = (char *)target; // argv[0] for helper
    for (int i = arg0 + 1; i < argc && n < 255; i++) child_argv[n++] = argv[i];
    child_argv[n] = NULL;
    pid_t pid = 0;
    rc = posix_spawn(&pid, target, NULL, &attr, child_argv, environ);
    posix_spawnattr_destroy(&attr);
    if (rc != 0) { fprintf(stderr, "disclaim-spawn: posix_spawn(%s) failed %d\n", target, rc); return 71; }
    int st = 0;
    pid_t w;
    do { w = waitpid(pid, &st, 0); } while (w < 0 && errno == EINTR);
    if (w < 0) return 72;
    if (WIFEXITED(st)) return WEXITSTATUS(st);
    if (WIFSIGNALED(st)) { int sig = WTERMSIG(st); signal(sig, SIG_DFL); raise(sig); return 128 + sig; }
    return 1;
}
