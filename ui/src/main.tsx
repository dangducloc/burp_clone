import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";

/** Exchange the launcher's one-time fragment for the host-only API cookie. */
async function bootstrapSession(): Promise<boolean> {
	const params = new URLSearchParams(window.location.hash.slice(1));
	const secret = params.get("bootstrap");
	// Remove the secret from the address bar, history and referrer sources before
	// any network request or application rendering takes place.
	window.history.replaceState(
		null,
		"",
		`${window.location.pathname}${window.location.search}`,
	);
	if (secret === null) return true; // an existing cookie (or direct Vite use)
	const response = await fetch("/v1/session", {
		method: "POST",
		headers: { authorization: `Bearer ${secret}` },
		credentials: "same-origin",
	});
	return response.status === 204;
}

const root = document.getElementById("root");
if (root) {
	void bootstrapSession()
		.then((authenticated) => {
			if (!authenticated) throw new Error("session bootstrap failed");
			createRoot(root).render(<App />);
		})
		.catch(() => {
			root.textContent =
				"Unable to open an authenticated session. Restart burpclone and use its Open UI action.";
		});
}
