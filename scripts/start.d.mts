export function needsBuild(rootDir?: string): boolean;
export function startPlan(rootDir?: string): "run" | "build" | "missing";
export function launchCompiled(rootDir?: string): void;
