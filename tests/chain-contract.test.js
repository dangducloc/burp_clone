// Stage 4.1 — run contract: validation, canonical hashing, route
// normalization/matching, deny precedence, class separation, default-zero
// budgets, lab-mode address classification (metadata/link-local always
// denied, IPv4-mapped IPv6 normalized, unknown refused).
import { describe, expect, it } from "vitest";
import {
	ContractRefusal,
	canonicalPath,
	contractHash,
	gateRequest,
	validateContract,
} from "../engine/chain/contract.js";
import { classifyAddress, labVerdict } from "../engine/chain/net_class.js";

function baseContract(overrides = {}) {
	return validateContract({
		target: "http://127.0.0.1:4660",
		mode: "lab",
		read_allowlist: ["GET ^/api/accounts/\\d+$"],
		...overrides,
	});
}

describe("contract validation (Stage 4.1)", () => {
	it("normalizes a contract with safe defaults", () => {
		const contract = baseContract();
		expect(contract).toMatchObject({
			version: 1,
			target: "http://127.0.0.1:4660",
			mode: "lab",
			write_budget: 0,
			probe_budget: 0,
		});
		expect(contract.scope).toBeNull();
	});

	it("rejects malformed targets, modes and wrong-class entries", () => {
		expect(() =>
			validateContract({ target: "not-a-url", mode: "lab" }),
		).toThrow(/origin/);
		expect(() =>
			validateContract({ target: "http://h:1/path", mode: "lab" }),
		).toThrow(/bare origin/);
		expect(() => baseContract({ mode: "yolo" })).toThrow(/mode/);
		expect(() => baseContract({ write_allowlist: ["GET ^/x$"] })).toThrow(
			/wrong class/,
		);
		expect(() => baseContract({ read_allowlist: ["POST ^/x$"] })).toThrow(
			/wrong class/,
		);
	});

	it("refuses positive budgets without explicit allowlist entries", () => {
		expect(() => baseContract({ write_budget: 3 })).toThrow(/write_allowlist/);
		expect(() =>
			baseContract({ probe_budget: 2, probe_allowlist: ["GET ^/probe$"] }),
		).not.toThrow();
	});
});

describe("canonical hashing", () => {
	it("is stable across key order and sensitive to any widening", () => {
		const a = contractHash(
			baseContract({ probe_allowlist: ["GET ^/fetch(\\?.*)?$"] }),
		);
		const b = contractHash(
			validateContract({
				probe_allowlist: ["GET ^/fetch(\\?.*)?$"],
				read_allowlist: ["GET ^/api/accounts/\\d+$"],
				mode: "lab",
				target: "http://127.0.0.1:4660",
			}),
		);
		expect(a).toBe(b);
		const widened = contractHash(
			baseContract({
				probe_allowlist: ["GET ^/fetch(\\?.*)?$", "GET ^/extra$"],
			}),
		);
		expect(widened).not.toBe(a);
		expect(a).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe("route canonicalization and gating", () => {
	it("normalizes percent-encoding and removes dot segments; query order preserved", () => {
		expect(canonicalPath("/api/a%63counts/1")).toBe("/api/accounts/1");
		expect(canonicalPath("/api/accounts/1?b=2&a=1")).toBe(
			"/api/accounts/1?b=2&a=1",
		);
	});

	it("refuses fragments, malformed encoding, dot segments and traversal", () => {
		for (const bad of [
			"/x#frag",
			"/x%zz",
			"/api/%2e%2e/admin",
			"/api/../admin",
			"/api/./x",
			"/a%2fb",
			"api/x",
		]) {
			expect(() => canonicalPath(bad)).toThrow();
		}
	});

	it("gates reads, refuses deny-first then allowlist then budgets", () => {
		const contract = baseContract({
			deny_routes: ["GET ^/api/accounts/99$"],
			probe_allowlist: ["GET ^/api/accounts/\\d+$"],
			probe_budget: 2,
		});
		expect(
			gateRequest(contract, {
				method: "GET",
				pathWithQuery: "/api/accounts/1",
			}),
		).toEqual({
			class: "read",
			probe: false,
		});
		expect(() =>
			gateRequest(contract, {
				method: "GET",
				pathWithQuery: "/api/accounts/99",
			}),
		).toThrow(ContractRefusal);
		expect(() =>
			gateRequest(contract, { method: "GET", pathWithQuery: "/api/other" }),
		).toThrow(/not-in-read-allowlist/);
		// a probe-classified request must ALSO match the probe allowlist
		expect(
			gateRequest(contract, {
				method: "GET",
				pathWithQuery: "/api/accounts/1",
				probe: true,
			}).probe,
		).toBe(true);
		const noProbe = baseContract();
		expect(() =>
			gateRequest(noProbe, {
				method: "GET",
				pathWithQuery: "/api/accounts/1",
				probe: true,
			}),
		).toThrow(/not-in-probe-allowlist/);
	});

	it("default-zero budgets refuse writes and probes", () => {
		const contract = baseContract({
			write_allowlist: ["DELETE ^/api/users/1$"],
		});
		expect(() =>
			gateRequest(contract, {
				method: "DELETE",
				pathWithQuery: "/api/users/1",
			}),
		).toThrow(/write-budget-zero/);
	});

	it("denies the metadata route pattern regardless of allowlists", () => {
		const contract = baseContract({
			read_allowlist: ["GET ^/"],
			deny_routes: ["GET ^/metadata"],
		});
		expect(() =>
			gateRequest(contract, { method: "GET", pathWithQuery: "/metadata" }),
		).toThrow(/denied-route/);
	});
});

describe("lab-mode address classification (Stage 4.1)", () => {
	it("always denies metadata, link-local, multicast, unspecified", () => {
		for (const [ip, expected] of [
			["169.254.169.254", "metadata"],
			["100.100.100.200", "metadata"],
			["fd00:ec2::254", "metadata"],
			["::ffff:169.254.169.254", "metadata"],
			["169.254.10.11", "link-local"],
			["fe80::1", "link-local"],
			["224.0.0.1", "multicast"],
			["ff02::1", "multicast"],
			["0.0.0.0", "unspecified"],
			["::", "unspecified"],
		]) {
			expect(classifyAddress(ip)).toBe(expected);
			expect(
				labVerdict({
					class: classifyAddress(ip),
					address: classifyAddress(ip) === "metadata" ? ip : ip,
				}).allowed,
			).toBe(false);
		}
	});

	it("allows loopback and private, refuses public without a lab target", () => {
		expect(classifyAddress("127.0.0.1")).toBe("loopback");
		expect(classifyAddress("10.1.2.3")).toBe("private");
		expect(classifyAddress("::ffff:127.0.0.1")).toBe("loopback");
		expect(
			labVerdict({ class: "loopback", address: "127.0.0.1" }).allowed,
		).toBe(true);
		expect(
			labVerdict({ class: "public", address: "93.184.216.34" }).allowed,
		).toBe(false);
		expect(
			labVerdict({ class: "public", address: "93.184.216.34" }, [
				"93.184.216.34",
			]).allowed,
		).toBe(true);
	});
});
