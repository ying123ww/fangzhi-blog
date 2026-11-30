import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import type { AstroIntegration } from "astro";
import sharp from "sharp";
import { siteConfig, themeBackground } from "../site.config";

const icons = [
	{ src: "icons/apple-touch-icon.png", size: 180 },
	{ src: "icons/icon-192.png", size: 192 },
	{ src: "icons/icon-512.png", size: 512 },
];

export function siteMetadata(base: string): AstroIntegration {
	return {
		name: "site-metadata",
		hooks: {
			"astro:build:done": async ({ dir }) => {
				const sitemap = new URL(`${base.replace(/\/+$/, "")}/sitemap-index.xml`, siteConfig.url);
				const manifest = {
					name: siteConfig.title,
					description: siteConfig.description,
					lang: siteConfig.lang,
					icons: icons.map(({ src, size }) => ({
						src,
						sizes: `${size}x${size}`,
						type: "image/png",
					})),
					start_url: "./",
					theme_color: themeBackground.light,
					background_color: themeBackground.light,
					display: "standalone",
				};
				await writeFile(
					new URL("robots.txt", dir),
					`User-agent: *\nAllow: /\nSitemap: ${sitemap.href}\n`,
				);
				await writeFile(new URL("manifest.webmanifest", dir), JSON.stringify(manifest, null, 2));
				const icon = new URL("icon.svg", dir);
				const source = await readFile(icon);
				await copyFile(icon, new URL("favicon.svg", dir));
				await mkdir(new URL("icons/", dir), { recursive: true });
				for (const { src, size } of [...icons, { src: "favicon-32x32.png", size: 32 }]) {
					const png = await sharp(source, { density: size })
						.resize(size, size, { fit: "contain", background: "#ffffff00" })
						.png()
						.toBuffer();
					await writeFile(new URL(src, dir), png);
				}
			},
		},
	};
}
