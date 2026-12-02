import type { ExecutionDriver, RunHandler } from "@evu/engine";

const attachedNames = new WeakMap<ExecutionDriver, Set<string>>();

export function ownHandlers(execution: ExecutionDriver) {
	const names = attachedNames.get(execution) ?? new Set<string>();
	attachedNames.set(execution, names);
	const owned = new Map<string, RunHandler>();

	function register(handler: RunHandler): void {
		const name = handler.name;
		const replacing = owned.has(name);
		if (!replacing && (names.has(name) || execution.getHandlerInfo?.(name) !== undefined)) {
			throw new Error(`Handler "${name}" is already registered on this engine.`);
		}
		names.add(name);
		try {
			execution.registerHandler(handler);
		} catch (error) {
			if (!replacing) names.delete(name);
			throw error;
		}
		owned.set(name, handler);
	}

	function unregister(name: string): void {
		const handler = owned.get(name);
		if (!handler) return;
		if (execution.isHandlerCurrent?.(handler) !== false) {
			execution.unregisterHandler?.(name);
		}
		owned.delete(name);
		names.delete(name);
	}

	return {
		has: (name: string) => owned.has(name),
		register,
		unregister,
		release() {
			for (const name of owned.keys()) unregister(name);
		},
	};
}
