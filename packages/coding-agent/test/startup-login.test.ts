import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
// --import takes a module specifier, not a filesystem path.
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("startup login flags", () => {
	it.each([
		{ flags: ["--login", "home"], loginName: "home" },
		{ flags: ["--no-login"], loginName: undefined },
		{ flags: [], loginName: "work" },
	])("selects $loginName for $flags and leaves the saved logins unchanged", async ({ flags, loginName }) => {
		const dirs = setup({ activeLogin: "work" });
		const savedLogins = readFileSync(dirs.loginsPath, "utf8");

		const result = await runRpcState(["--no-session", "--model", "openai/gpt-5.5", ...flags], dirs, {
			TEST_LOGIN_WORK: "work-key",
			TEST_LOGIN_HOME: "home-key",
		});

		expect({ code: result.code, stderr: result.stderr, loginName: result.loginName }).toEqual({
			code: 0,
			stderr: "",
			loginName,
		});
		expect(readFileSync(dirs.loginsPath, "utf8")).toBe(savedLogins);
	});

	it("refuses a login that does not exist", async () => {
		const dirs = setup({ activeLogin: "work" });

		const result = await runRpcState(["--no-session", "--model", "openai/gpt-5.5", "--login", "absent"], dirs, {});

		expect(result).toEqual({
			code: 1,
			stderr: 'Error: Named login "absent" does not exist for provider "openai".\n',
			loginName: undefined,
		});
	});

	it.each(["work", "home"])("refuses login %s when its variable is empty", async (loginName) => {
		// NOTE: "work" is already active, which must not skip the check.
		const dirs = setup({ activeLogin: "work" });
		const variable = loginName === "work" ? "TEST_LOGIN_WORK" : "TEST_LOGIN_HOME";

		const result = await runRpcState(["--no-session", "--model", "openai/gpt-5.5", "--login", loginName], dirs, {
			[variable]: "",
		});

		expect(result).toEqual({
			code: 1,
			stderr: `Error: Environment variable "${variable}" for named login "${loginName}" is missing or empty.\n`,
			loginName: undefined,
		});
	});

	it("records a changed selection once in a resumed session", async () => {
		const dirs = setup({ activeLogin: "work" });
		const sessionFile = createAnsweredSession(dirs);
		const args = ["--session", sessionFile, "--model", "openai/gpt-5.5", "--login", "home"];

		await runRpcState(args, dirs, { TEST_LOGIN_HOME: "home-key" });
		await runRpcState(args, dirs, { TEST_LOGIN_HOME: "home-key" });

		expect(readModelChanges(sessionFile)).toEqual([{ provider: "openai", modelId: "gpt-5.5", loginName: "home" }]);
	});

	it("records nothing in a resumed session that keeps its selection", async () => {
		const dirs = setup({ activeLogin: "work" });
		const sessionFile = createAnsweredSession(dirs);

		await runRpcState(["--session", sessionFile, "--model", "anthropic/claude-sonnet-4-5", "--no-login"], dirs, {});

		expect(readModelChanges(sessionFile)).toEqual([]);
	});
});

interface CliDirs {
	agentDir: string;
	projectDir: string;
	loginsPath: string;
}

function setup({ activeLogin }: { activeLogin: string }): CliDirs {
	const root = mkdtempSync(join(tmpdir(), "pi-startup-login-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const projectDir = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(projectDir);
	const loginsPath = join(agentDir, "provider-logins.json");
	writeFileSync(
		loginsPath,
		JSON.stringify({
			version: 1,
			providers: {
				openai: { activeLogin, logins: { work: { env: "TEST_LOGIN_WORK" }, home: { env: "TEST_LOGIN_HOME" } } },
			},
		}),
	);
	return { agentDir, projectDir, loginsPath };
}

function createAnsweredSession(dirs: CliDirs): string {
	const sessionFile = join(dirs.projectDir, "session.jsonl");
	const timestamp = "2026-12-27T12:00:00.000Z";
	const entries = [
		{ type: "session", version: 3, id: "answered-session", timestamp, cwd: dirs.projectDir },
		{
			type: "message",
			id: "assistant-1",
			parentId: null,
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hello" }],
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				timestamp: 1798372800000,
			},
		},
	];
	writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return sessionFile;
}

function readModelChanges(sessionFile: string): object[] {
	return readFileSync(sessionFile, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { type: string; provider: string; modelId: string; loginName?: string })
		.filter((entry) => entry.type === "model_change")
		.map(({ provider, modelId, loginName }) => ({ provider, modelId, loginName }));
}

async function runRpcState(
	args: string[],
	dirs: CliDirs,
	env: Record<string, string>,
): Promise<{ code: number | null; stderr: string; loginName: string | undefined }> {
	const child = spawn(
		process.execPath,
		["--import", sourceResolverUrl, cliPath, "--mode", "rpc", "--no-extensions", ...args],
		{
			cwd: dirs.projectDir,
			env: { ...process.env, ...env, [ENV_AGENT_DIR]: dirs.agentDir, PI_OFFLINE: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
		if (stdout.includes('"command":"get_state"')) child.stdin.end();
	});
	// NOTE: Pi can refuse its flags and exit before it reads stdin.
	child.stdin.on("error", () => {});
	child.stdin.write(`${JSON.stringify({ id: "state", type: "get_state" })}\n`);

	const code = await new Promise<number | null>((resolvePromise, reject) => {
		const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
		child.on("error", reject);
		child.on("close", (exitCode) => {
			clearTimeout(timeout);
			resolvePromise(exitCode);
		});
	});
	const state = stdout
		.split("\n")
		.filter((line) => line.includes('"command":"get_state"'))
		.map((line) => JSON.parse(line) as { data: { loginName?: string } })[0];
	return { code, stderr, loginName: state?.data.loginName };
}
