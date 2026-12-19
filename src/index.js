const path = require("path");
const os = require("os");
const fs = require("fs");
const dotenv = require("dotenv");

const { readConfig } = require("./infra/config/config");
const { FeishuBotRuntime } = require("./app/feishu-bot-runtime");
const { installLogRedaction } = require("./shared/log-redaction");

function loadEnv() {
  ensureDefaultConfigDirectory();

  const envCandidates = [
    process.env.AGENT_BRIDGE_ENV_FILE,
    path.join(process.cwd(), ".env"),
    defaultAgentBridgeEnvPath(),
    path.join(os.homedir(), ".codex-im", ".env"),
  ].filter(Boolean);

  for (const envPath of envCandidates) {
    if (!fs.existsSync(envPath)) {
      continue;
    }
    dotenv.config({ path: envPath });
    return;
  }

  dotenv.config();
}

function defaultAgentBridgeEnvPath() {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "agent-feishu-bridge", ".env");
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "agent-feishu-bridge", ".env");
}

function ensureDefaultConfigDirectory() {
  const defaultConfigDir = path.dirname(defaultAgentBridgeEnvPath());
  fs.mkdirSync(defaultConfigDir, { recursive: true });
}

function installShutdownHandlers(runtime) {
  let shuttingDown = false;
  const handleSignal = (signal) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[codex-im] received ${signal}, shutting down cleanly`);
    const forceTimer = setTimeout(() => {
      try {
        runtime?.flushSessionStore?.();
      } catch {}
      process.exit(0);
    }, 5000);
    forceTimer.unref?.();

    Promise.resolve()
      .then(() => (typeof runtime?.stop === "function" ? runtime.stop() : runtime?.flushSessionStore?.()))
      .catch((error) => {
        console.warn(`[codex-im] shutdown error: ${error?.message || error}`);
      })
      .finally(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
  };

  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  process.once("SIGINT", () => handleSignal("SIGINT"));
}

async function main({ onRuntime } = {}) {
  installLogRedaction();
  loadEnv();
  const config = readConfig();

  if (!config.mode || config.mode === "feishu-bot") {
    const runtime = new FeishuBotRuntime(config);
    onRuntime?.(runtime);
    if (require.main === module) {
      installShutdownHandlers(runtime);
    }
    try {
      await runtime.start();
    } catch (error) {
      runtime.flushSessionStore();
      throw error;
    }
    return;
  }

  console.error("Usage: agent-bridge [feishu-bot]");
  process.exit(1);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[codex-im] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { defaultAgentBridgeEnvPath, loadEnv, main };
