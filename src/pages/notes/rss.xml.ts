import { getCollection } from "astro:content";
import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { siteConfig } from "@/site.config";
import { sitePath } from "@/utils/sitePath";

export const GET: APIRoute = async ({ site, url }) => {
	const notes = await getCollection("note");

	return rss({
		title: `${siteConfig.title} · 手记`,
		description: "方知的技术手记与简短观察。",
		site: new URL(sitePath("/"), site ?? url),
		customData: "<language>zh-CN</language>",
		items: notes.map((note) => ({
			title: note.data.title,
			description: note.data.description,
			pubDate: note.data.publishDate,
			link: sitePath(`/notes/${note.id}/`),
		})),
	});
};
