// launcher.c — minimal Dock/Spotlight app that runs guard/launch-app.sh.
//
// Build (choose a short ASCII path; it becomes /Applications/Claude Code.app):
//   clang -O2 -DCLAUDE_LOCAL_BASE='"/Users/<user>/OpenClaudeDesctop"' guard/launcher.c -o "/Applications/Claude Code.app/Contents/MacOS/Claude"
// Bundle layout (see README §4):
//   Contents/MacOS/Claude        this binary
//   Contents/Info.plist          CFBundleExecutable=Claude, CFBundleIdentifier=local.oap.claude-launcher
//   Contents/Resources/electron.icns  optional icon (copy from Claude.app)
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

#ifndef CLAUDE_LOCAL_BASE
#define CLAUDE_LOCAL_BASE "."
#endif

int main(int argc, char **argv) {
    (void)argc;
    (void)argv;
    char script[4096];
    int n = snprintf(script, sizeof script, "%s/guard/launch-app.sh", CLAUDE_LOCAL_BASE);
    if (n <= 0 || (size_t)n >= sizeof script) return 1;
    char *args[] = { "/bin/bash", script, NULL };
    execv("/bin/bash", args);
    perror("claude-launcher");
    return 1;
}
