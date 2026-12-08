import { captureTree, captureTrees, type TreeCapture, type WorkingTree } from "./working-tree.ts";

export type CallSnapshot = {
	readonly before: Promise<TreeCapture[]>;
	readonly after: (tree: WorkingTree) => Promise<WorkingTree>;
	readonly restored: Set<string>;
	readonly release: () => void;
};

type ActiveCall = { readonly snapshot: Omit<CallSnapshot, "release">; users: number };
const active = new Map<string, ActiveCall>();

export const acquireCallSnapshot = (cwd: string, agent: string, id: string): CallSnapshot => {
	const key = JSON.stringify([cwd, agent, id]);
	let call = active.get(key);
	if (call === undefined) {
		const afterByRoot = new Map<string, Promise<WorkingTree>>();
		call = {
			users: 0,
			snapshot: {
				restored: new Set(),
				before: captureTrees(cwd),
				after: tree => {
					let pending = afterByRoot.get(tree.root);
					if (pending === undefined) {
						pending = captureTree(tree.root, tree).then(({ tree: snapshot }) => snapshot);
						afterByRoot.set(tree.root, pending);
					}
					return pending;
				},
			},
		};
		active.set(key, call);
	}
	const joined = call;
	joined.users++;
	return {
		...joined.snapshot,
		release: () => {
			if (--joined.users === 0) active.delete(key);
		},
	};
};
