# 方知

以 Astro Cactus 为基础的中文技术博客，关注芯片和大模型预训练。

## 本地预览

使用 Node.js 24 和 pnpm。

```sh
pnpm install
pnpm dev
```

`pnpm build` 生成 `dist/`。

## GitHub Pages

将源码放入自己的 GitHub 仓库，在 **Settings → Pages → Source** 选择 **GitHub Actions**。首次可以从 **Actions → Deploy to GitHub Pages** 手动运行。此后提交到 `main` 会触发构建和发布，部署任务会显示访问地址。

工作流读取 GitHub Pages 给出的站点域名和路径。账号站、项目子路径和绑定独立域名后的构建使用同一份配置。首页预览用的五篇样稿留在本地，Git 会忽略这些文件。

## 写作

长文放在 `content/posts/`，手记放在 `content/notes/`。例如，新增长文可以使用以下开头。

```yaml
---
title: "文章标题"
description: "一句话摘要"
publishDate: "2026-11-30"
draft: true
pinned: false
tags: [芯片, 预训练]
---
```

手记使用 `title` 和 `publishDate`。长文把 `draft` 改为 `false` 后会进入归档，`pinned: true` 会把它放到首页代表作。添加第一篇内容后，如果已运行的开发预览没有检测到它，重启开发服务器。公开邮箱可在 `src/site.config.ts` 中填写。

## 源码

基于 [Astro Cactus](https://github.com/chrismwilliams/astro-theme-cactus)。上游许可见 [LICENSE](LICENSE)。
