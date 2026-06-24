import { runClioCommand } from "./clio.js";
import { printError } from "./shared.js";

const DEFAULT_PORT = 8765;
const DEFAULT_HOST = "127.0.0.1";

const HELP = `clio gact [--port N] [--host H]

Serve Clio Coder as a native GACT v0.2 server over HTTP + SSE.

Unlike 'clio acp' (stdio JSON-RPC for ACP frontends), this command drives
clio-coder's own chat loop and domains directly, exposing its real targets,
models, and agent fleet over the GACT contract so a GACT desktop/web client
sees live clio-coder data.

Options:
  --port N    listen port (default ${DEFAULT_PORT})
  --host H    bind address (default ${DEFAULT_HOST})
  --help, -h  show this help
`;

interface ParsedArgs {
	readonly port: number;
	readonly host: string;
}

function parseArgs(args: ReadonlyArray<string>): ParsedArgs | { error: string } {
	let port = DEFAULT_PORT;
	let host = DEFAULT_HOST;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--port" || arg === "-p") {
			const value = args[++i];
			if (value === undefined) return { error: "--port requires a value" };
			const parsed = Number.parseInt(value, 10);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
				return { error: `invalid port: ${value}` };
			}
			port = parsed;
		} else if (arg?.startsWith("--port=")) {
			const parsed = Number.parseInt(arg.slice("--port=".length), 10);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
				return { error: `invalid port: ${arg}` };
			}
			port = parsed;
		} else if (arg === "--host") {
			const value = args[++i];
			if (value === undefined || value.length === 0) return { error: "--host requires a value" };
			host = value;
		} else if (arg?.startsWith("--host=")) {
			host = arg.slice("--host=".length);
			if (host.length === 0) return { error: "--host requires a value" };
		} else {
			return { error: `unknown clio gact option: ${arg ?? ""}` };
		}
	}
	return { port, host };
}

export async function runGactCommand(
	args: ReadonlyArray<string>,
	options: { apiKey?: string; noContextFiles?: boolean; noSkills?: boolean; skillPaths?: ReadonlyArray<string> } = {},
): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	const parsed = parseArgs(args);
	if ("error" in parsed) {
		printError(parsed.error);
		process.stdout.write(HELP);
		return 2;
	}
	return await runClioCommand({
		...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
		...(options.noContextFiles ? { noContextFiles: true } : {}),
		...(options.noSkills ? { noSkills: true } : {}),
		...(options.skillPaths && options.skillPaths.length > 0 ? { skillPaths: options.skillPaths } : {}),
		gact: { port: parsed.port, host: parsed.host },
	});
}
