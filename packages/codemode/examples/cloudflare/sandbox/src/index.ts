export { CodemodeSandboxDurableObject as Sandbox } from "@evu/codemode/cloudflare";

export default {
	fetch: () => new Response("Not found", { status: 404 }),
};
