// `bc roles` — the operator surface for named role profiles (Stage 1.7).
//
//   bc roles set <name>     read a JSON header map from stdin and store it
//                           encrypted (the local role key; metadata-only reads)
//   bc roles list           names, header counts, fingerprints
//   bc roles delete <name>  remove a role (runs referencing it fail
//                           `unknown-role` until it is configured again)
//
// Values go IN through stdin and never come back out: the store answers with
// names, counts and non-reversible fingerprints. The sender is the sole
// consumer of the values.
import {
	deleteRole,
	listRoles,
	RoleError,
	setRole,
} from "../../authz/roles.js";
import { openDb } from "../../store/repo.js";
import { flagValue } from "../cli.js";

/** Reads all of stdin as UTF-8. */
async function readStdin() {
	const chunks = [];
	for await (const chunk of process.stdin) chunks.push(chunk);
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {string[]} argv
 */
export async function rolesCommand(argv) {
	const action = argv[1];
	const name = argv[2];
	const dbPath = flagValue(argv, "--db") ?? "data/proxy.sqlite";
	if (action !== "set" && action !== "list" && action !== "delete") {
		console.error(
			"usage: bc roles set <name>   (JSON header map on stdin)\n" +
				"       bc roles list\n" +
				"       bc roles delete <name>",
		);
		process.exitCode = 1;
		return;
	}
	if (
		(action === "set" || action === "delete") &&
		(name === undefined || name.startsWith("--"))
	) {
		console.error(`roles: ${action} needs a role name`);
		process.exitCode = 1;
		return;
	}
	const db = openDb(dbPath);
	try {
		if (action === "set") {
			const text = await readStdin();
			/** @type {unknown} */
			let headers;
			try {
				headers = JSON.parse(text);
			} catch {
				console.error("roles: stdin is not valid JSON");
				process.exitCode = 1;
				return;
			}
			if (
				headers === null ||
				typeof headers !== "object" ||
				Array.isArray(headers)
			) {
				console.error(
					'roles: stdin must be a JSON object of header name -> value, e.g. {"Authorization": "Bearer …"}',
				);
				process.exitCode = 1;
				return;
			}
			const role = setRole(
				db,
				name,
				/** @type {Record<string, string>} */ (headers),
			);
			// metadata only — the values that went in never come back out
			console.log(
				`role "${role.name}" configured: ${role.header_count} header(s), fingerprint ${role.fingerprint.slice(0, 16)}…`,
			);
			return;
		}
		if (action === "list") {
			const roles = listRoles(db);
			if (roles.length === 0) {
				console.log("no roles configured (bc roles set <name>)");
				return;
			}
			for (const role of roles) {
				console.log(
					`${role.name}  ${role.header_count} header(s)  fingerprint ${role.fingerprint.slice(0, 16)}…`,
				);
			}
			return;
		}
		// delete
		if (!deleteRole(db, name)) {
			console.error(`roles: unknown-role: "${name}" is not configured`);
			process.exitCode = 1;
			return;
		}
		console.log(`role "${name}" deleted`);
	} catch (err) {
		if (err instanceof RoleError) {
			console.error(`roles: ${err.message}`);
			process.exitCode = 1;
			return;
		}
		throw err;
	} finally {
		db.close();
	}
}
