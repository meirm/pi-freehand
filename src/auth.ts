import {
	type Api,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthType,
	type Credential,
	type CredentialInfo,
	type CredentialStore,
	type Model,
	type MutableModels,
} from "@earendil-works/pi-ai";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { type GlobalConfig, assert } from "./types.ts";

let oauthRegistered = false;

export function freehandHome(): string {
	return process.env.PI_FREEHAND_HOME || join(homedir(), ".pi-freehand");
}

export function ensureDir(dir: string, mode = 0o700): void {
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true, mode });
	}
}

export function writeJsonAtomic(filePath: string, data: unknown, mode = 0o644): void {
	ensureDir(dirname(filePath), 0o700);
	const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf-8", mode });
	chmodSync(tmp, mode);
	renameSync(tmp, filePath);
}

export function readJsonSafe<T>(filePath: string, fallback: T): T {
	try {
		if (!existsSync(filePath)) return fallback;
		return JSON.parse(readFileSync(filePath, "utf-8")) as T;
	} catch {
		return fallback;
	}
}

export function loadGlobalConfig(): GlobalConfig {
	return readJsonSafe<GlobalConfig>(join(freehandHome(), "config.json"), {});
}

export function saveGlobalConfig(cfg: GlobalConfig): void {
	writeJsonAtomic(join(freehandHome(), "config.json"), cfg, 0o600);
}

type AuthFileMap = Record<string, Credential>;

/**
 * CredentialStore backed by ~/.pi-freehand/auth.json with read fallback to ~/.pi/agent/auth.json
 * so users already logged into Pi can run pi-freehand immediately.
 * If an OAuth token inherited from ~/.pi/agent/auth.json refreshes, we update that same backing
 * file atomically so single-use rotated refresh tokens stay valid for both tools.
 */
export class FileCredentialStore implements CredentialStore {
	private primaryPath: string;
	private fallbackPath: string;
	private chains = new Map<string, Promise<unknown>>();

	constructor(
		primaryPath = join(freehandHome(), "auth.json"),
		fallbackPath = join(homedir(), ".pi", "agent", "auth.json"),
	) {
		this.primaryPath = primaryPath;
		this.fallbackPath = fallbackPath;
	}

	private readMap(path: string): AuthFileMap {
		const raw = readJsonSafe<unknown>(path, {});
		return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as AuthFileMap) : {};
	}

	private enqueue<T>(providerId: string, task: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
		const prev = this.chains.get(providerId) ?? Promise.resolve();
		const queued = (async () => {
			await prev.catch(() => {});
			options?.signal?.throwIfAborted();
			return task();
		})();
		const tail = queued.catch(() => {});
		this.chains.set(providerId, tail);
		void tail.then(() => {
			if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
		});
		return queued;
	}

	async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
		options?.signal?.throwIfAborted();
		const primary = this.readMap(this.primaryPath);
		if (primary[providerId]) return primary[providerId];
		const fallback = this.readMap(this.fallbackPath);
		return fallback[providerId];
	}

	async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		options?.signal?.throwIfAborted();
		const merged = { ...this.readMap(this.fallbackPath), ...this.readMap(this.primaryPath) };
		return Object.entries(merged).map(([providerId, cred]) => ({ providerId, type: cred.type }));
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		return this.enqueue(
			providerId,
			async () => {
				const primary = this.readMap(this.primaryPath);
				const fallback = this.readMap(this.fallbackPath);
				const fromPrimary = Boolean(primary[providerId]);
				const current = primary[providerId] ?? fallback[providerId];
				const next = await fn(current);
				options?.signal?.throwIfAborted();
				if (next !== undefined) {
					const useFallback = !fromPrimary && current?.type === "oauth" && next.type === "oauth" && existsSync(this.fallbackPath);
					if (useFallback) {
						fallback[providerId] = next;
						writeJsonAtomic(this.fallbackPath, fallback, 0o600);
					} else {
						primary[providerId] = next;
						writeJsonAtomic(this.primaryPath, primary, 0o600);
					}
				}
				return next ?? current;
			},
			options,
		);
	}

	delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
		return this.enqueue(
			providerId,
			async () => {
				const primary = this.readMap(this.primaryPath);
				if (providerId in primary) {
					delete primary[providerId];
					writeJsonAtomic(this.primaryPath, primary, 0o600);
				}
			},
			options,
		);
	}
}

export function createModelRuntime(): MutableModels {
	if (!oauthRegistered) {
		registerBunOAuthFlows();
		oauthRegistered = true;
	}
	return builtinModels({
		credentials: new FileCredentialStore(),
	});
}

const PREFERRED_FRONTIER_MODELS: Array<[string, string]> = [
	["anthropic", "claude-opus-5-5"],
	["openai", "gpt-6.2-astra"],
	["openai", "gpt-6-astra"],
	["openai-codex", "gpt-6.2-astra"],
	["openai-codex", "gpt-6-astra"],
	["openai-codex", "gpt-6.2-sol"],
	["google", "gemini-4-neon"],
	["google", "gemini-4-carbon"],
	["openrouter", "anthropic/claude-opus-5.5"],
	["openrouter", "openai/gpt-6-astra"],
];

export async function resolveModel(models: MutableModels, spec?: string): Promise<Model<Api>> {
	const available = await models.getAvailable();
	const cfg = loadGlobalConfig();
	const target = spec?.trim() || (cfg.defaultProvider && cfg.defaultModel ? `${cfg.defaultProvider}/${cfg.defaultModel}` : undefined);

	if (target) {
		const slash = target.indexOf("/");
		if (slash > 0) {
			const provider = target.slice(0, slash);
			const id = target.slice(slash + 1);
			const exact = models.getModel(provider, id);
			if (exact) return exact;
		}
		// Match bare model id (or openrouter-style org/model) among authenticated providers first, then all providers.
		const availMatch = available.find((m) => m.id === target);
		if (availMatch) return availMatch;
		const anyMatch = models.getModels().find((m) => m.id === target);
		if (anyMatch) return anyMatch;
		throw new Error(`Model not found: "${target}". Run \`fh models\` to list available models.`);
	}

	assert(available.length > 0, "No authenticated model providers found. Run `fh login` or set an API key env var.");
	for (const [provider, id] of PREFERRED_FRONTIER_MODELS) {
		const hit = available.find((m) => m.provider === provider && m.id === id);
		if (hit) return hit;
	}
	return available[0]!;
}

export async function runLogin(models: MutableModels, providerArg?: string): Promise<void> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const providers = models.getProviders();
		let providerId = providerArg?.trim();
		if (!providerId) {
			console.log("Available providers (examples: openai-codex, anthropic, openai, google, openrouter):");
			const names = providers.map((p) => p.id).join(", ");
			console.log(`  ${names}`);
			providerId = (await rl.question("Provider id: ")).trim();
		}
		const provider = models.getProvider(providerId);
		if (!provider) {
			throw new Error(`Unknown provider: ${providerId}`);
		}
		const hasOAuth = Boolean(provider.auth.oauth);
		const hasApiKey = Boolean(provider.auth.apiKey?.login);
		let authType: AuthType;
		if (hasOAuth && hasApiKey) {
			const choice = (await rl.question("Auth type [1=oauth, 2=api_key] (default 1): ")).trim();
			authType = choice === "2" ? "api_key" : "oauth";
		} else if (hasOAuth) {
			authType = "oauth";
		} else if (hasApiKey) {
			authType = "api_key";
		} else {
			throw new Error(`Provider ${providerId} uses ambient credentials (environment variables / cloud ADC) and has no interactive login.`);
		}

		const interaction: AuthInteraction = {
			notify(event) {
				if (event.type === "info") console.log(event.message);
				else if (event.type === "auth_url") {
					console.log(`\nOpen this URL to authenticate:\n  ${event.url}`);
					if (event.instructions) console.log(event.instructions);
				} else if (event.type === "device_code") {
					console.log(`\nVisit ${event.verificationUri} and enter code: ${event.userCode}`);
				} else if (event.type === "progress") {
					console.log(`... ${event.message}`);
				}
			},
			async prompt(p) {
				if (p.type === "select") {
					p.options.forEach((o, i) => console.log(`  [${i + 1}] ${o.label}${o.description ? ` — ${o.description}` : ""}`));
					const ans = (await rl.question(`${p.message} (1-${p.options.length}): `)).trim();
					const idx = Number.parseInt(ans, 10) - 1;
					const chosen = p.options[idx] ?? p.options[0];
					assert(chosen, "No option selected");
					return chosen.id;
				}
				return (await rl.question(`${p.message}: `)).trim();
			},
		};

		await models.login(providerId, authType, interaction);
		console.log(`Logged in to ${providerId} (${authType}). Saved under ${join(freehandHome(), "auth.json")}.`);
	} finally {
		rl.close();
	}
}

export async function runLogout(models: MutableModels, providerId: string): Promise<void> {
	await models.logout(providerId);
	console.log(`Removed stored credential for ${providerId} from ${join(freehandHome(), "auth.json")}.`);
}
