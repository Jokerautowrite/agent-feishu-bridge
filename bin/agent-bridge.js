#!/usr/bin/env node

const fs = require("fs");
const { installLogRedaction, redactSensitiveText } = require("../src/shared/log-redaction");
installLogRedaction();
const { main } = require("../src/index");

function writeFatalDiagnostic(label, error = "") {
  const detail = redactSensitiveText(error instanceof Error ? (error.stack || error.message) : String(error || ""));
  const line = `${new Date().toISOString()} ${label}${detail ? `\n${detail}` : ""}\n`;
  try {
    if (process.env.AGENT_BRIDGE_FATAL_LOG) {
      fs.appendFileSync(process.env.AGENT_BRIDGE_FATAL_LOG, line, { encoding: "utf8", mode: 0o600 });
    }
  } catch {
    // Diagnostics must never mask the original failure.
  }
  console.error(`[codex-im] ${label}${detail ? `: ${detail}` : ""}`);
}

let runtime;
const flushSessionStore = () => runtime?.flushSessionStore();

let shuttingDown = false;
for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.on(signal, () => {
    if (typeof runtime?.stop !== "function") {
      flushSessionStore();
      process.exit(exitCode);
      return;
    }
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[codex-im] received ${signal}, shutting down cleanly`);
    const forceTimer = setTimeout(() => {
      flushSessionStore();
      process.exit(exitCode);
    }, 5000);
    forceTimer.unref?.();
    Promise.resolve()
      .then(() => runtime.stop())
      .catch((error) => {
        writeFatalDiagnostic(`shutdown error (${signal})`, error);
        flushSessionStore();
      })
      .finally(() => {
        clearTimeout(forceTimer);
        process.exit(exitCode);
      });
  });
}

process.on("uncaughtExceptionMonitor", (error) => {
  flushSessionStore();
  writeFatalDiagnostic("uncaught exception", error);
});
process.on("unhandledRejection", (error) => {
  flushSessionStore();
  writeFatalDiagnostic("unhandled rejection", error);
});
process.on("beforeExit", (code) => {
  flushSessionStore();
  writeFatalDiagnostic(`process beforeExit code=${code}`);
});
process.on("exit", (code) => {
  flushSessionStore();
  writeFatalDiagnostic(`process exit code=${code}`);
});

main({ onRuntime: (instance) => { runtime = instance; } }).catch((error) => {
  flushSessionStore();
  writeFatalDiagnostic("startup failure", error);
  process.exit(1);
});
