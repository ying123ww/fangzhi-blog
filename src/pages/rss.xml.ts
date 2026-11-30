import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { getAllPosts } from "@/data/post";
import { siteConfig } from "@/site.config";
import { sitePath } from "@/utils/sitePath";

export const GET: APIRoute = async ({ site, url }) => {
	const posts = await getAllPosts();

	return rss({
		title: `${siteConfig.title} · 长文`,
		description: siteConfig.description,
		site: new URL(sitePath("/"), site ?? url),
		customData: "<language>zh-CN</language>",
		items: posts.map((post) => ({
			title: post.data.title,
			description: post.data.description,
			pubDate: post.data.publishDate,
			link: sitePath(`/posts/${post.id}/`),
		})),
	});
};
