const basePath = import.meta.env.BASE_URL.replace(/\/+$/, "");

export function sitePath(path: string): string {
	if (!path.startsWith("/") || path.startsWith("//")) return path;
	return `${basePath}${path}`;
}
