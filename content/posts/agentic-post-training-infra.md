---
title: "异军突起，AI Infra的新热点是？"
description: "Post-training正成为AI基础设施的核心，推动大规模AgentRL训练的系统优化与资源管理。"
publishDate: "2026-08-14"
draft: false
pinned: false
tags: ["AI Infra", "后训练", "强化学习"]
---

过去几年，当我们谈论 AI Infrastructure 时，讨论的重点往往集中在两个阶段：Pre-training 和 Inference。

Pre-training 已经形成了一套相对成熟的系统工程范式。一个数百亿、数千亿乃至万亿参数的模型如何拆分到成百上千张 GPU 上，Tensor Parallelism、Pipeline Parallelism 和 Data Parallelism 应当如何组合，怎样减少 pipeline bubble、避免昂贵的跨节点通信、提高 GPU 利用率，都是这一阶段的经典 Infra 问题。Megatron-LM 的大规模训练工作[^megatron]就是典型案例：它将 tensor、pipeline 与 data parallelism 组合，在 3072 张 A100 上训练万亿参数模型，并报告了 502 PFLOP/s 的聚合吞吐；其系统设计的核心问题正是计算效率、通信、显存与 pipeline scheduling 之间的权衡。

Inference 侧也已经形成了自己的系统语言：KV Cache、prefix caching、continuous batching、speculative decoding、Prefill-Decode disaggregation、request scheduling，以及围绕延迟、吞吐与单位 token 成本展开的一系列系统优化。即使到了 Kimi K3 这样的 1M-context 模型，其 serving infrastructure 仍然延续这条主线，只是进一步把 cache management、专用 kernel 和 fleet-level scheduling 推到了更大的系统尺度。

但是进入 Reasoning Model 和 Agent 时代之后，另一个阶段正在从模型训练流程中的“后半程”，逐渐变成一套独立的系统工程问题：Post-training。

## 1. Post-training 正在从“收尾阶段”变成新的重要算力中心

一个很直观的信号来自小米 MiMo 团队负责人罗福莉。在 2026 年 4 月的一次长访谈中，她谈到模型团队内部 GPU 资源分配的变化。按照她给出的经验判断，在过去的 Chat 模型时代，Research、Pre-training 和 Post-training 的用卡比例可能非常悬殊，例如 3:5:1；而现在，她认为更合理的比例可能变成 3:1:1。她进一步判断，Pre-training 与 Post-training 达到 1:1 可能是 2026 年正在发生的重要变化，顶尖团队可能已经接近这一状态。

所以在部分 frontier model 团队的判断中，Post-training 已经不再是 Pre-training 完成后投入少量资源进行对齐和微调的阶段，而<u>开始成为需要与 Pre-training 同量级考虑的重要算力方向。</u>

小米自己的 MiMo-V2-Flash 技术报告提供了更直接的技术证据。报告在摘要中明确提出，其设计目标之一是 efficiently scale post-training compute，并为此引入 Multi-Teacher On-Policy Distillation（MOPD）；与此同时，报告又独立设置了 Scaling Reinforcement Learning 与 RL Infrastructures 两部分，分别讨论 non-agentic RL、agentic RL 以及相应的系统基础设施。

值得注意的是，为了让大规模 Agentic RL 真正稳定、高效地运行，MiMo 增加了：Rollout Routing Replay，Data Scheduler，Toolbox，Tool Manager

其中，Rollout Routing Replay（R3）针对 MoE rollout 与 training 阶段可能出现的 expert-routing mismatch；Data Scheduler 将 micro-batch scheduling 下沉到更细粒度的 sequence scheduling，并引入 partial rollout、staleness control 和 load balancing；Toolbox 与 Tool Manager 则进一步负责工具资源 quota、QPS、environment pre-warming、异步 reward computation、timeout recovery 与 monitoring。

这说明一个重要变化：

> 在现代 Reasoning / Agentic Post-training 中，系统问题已经成为与 RL 算法同等重要的一等问题。

算法决定“模型应该如何更新”，而 Infra 决定这些训练信号能否以足够高的吞吐、足够低的成本和足够稳定的方式被持续生产出来。

## 2. Kimi K3：Post-training 已经扩展成一整套 Infrastructure Stack

2026 年发布的 Kimi K3 技术报告把这种变化展现得更加明显。如果只看目录，就会发现，它对 Post-training 的定义已经远远超出了“选择哪一个 RL 算法”。Post-training 章节除了 SFT、RL、Reasoning Effort RL 和 On-policy Distillation，还专门包含 RL Task Synthesis and Agentic Environments；而在独立的 Infrastructure 章节中，又出现了 Infra for 1M Agentic RL 和单独的 Sandbox Infrastructure。

Kimi K3 的 Post-training 明确针对 1M context 的 test-time scaling 进行设计。其 RL 覆盖 long-horizon coding、general agents、reasoning 与 knowledge tasks；训练 environments 包括 search、专业知识工作、软件工程、kernel optimization、多模态 tool use、persistent assistant、Web development 和 autonomous execution。报告指出，这类 trajectory 经常跨越数百甚至数千次 tool call，并积累数百万 context tokens。

这意味着 Agent RL 的训练对象已经不再只是：

prompt → model → answer → reward

而更接近：

<img src="../../images/post-originals/agentic-post-training-infra/rollout-diagram.jpg" alt="RL Trainer、Rollout Engine、Environment / Sandbox 与奖励反馈流程" width="944" height="678" loading="lazy" decoding="async">

在这套系统里，GRPO、PPO、GSPO 或 distillation 依然重要，但它们主要负责如何从 trajectory 和 reward 更新 policy。

真正把算法变成一个可大规模运行系统，还需要另外几组组件：Megatron/FSDP 等 Training Engine；SGLang 一类 Rollout Engine；随后是负责 tool use 与真实状态变化的 Environment/Sandbox；此外还有 Learning-Signal Plane，例如 Reward、Verifier、Task Synthesis、Evaluation 和 Trajectory/Data 管理；最底层则是跨 GPU、跨节点的 scheduler、resource manager、observability 和 fault tolerance。真正困难的地方，往往发生在这些层的交界处。

## 3. 为什么 Sandbox 会变成 Post-training Infra 的核心组成部分

我认为 Agent 时代一个非常值得关注的变化：Environment 和 Sandbox[^environment-sandbox] 正在成为新的基础设施层。

传统语言模型训练的数据大多可以提前准备好。文本已经存在于 dataset 中，训练系统需要解决的是“如何更快地把 token 喂给 GPU”。但 Agent RL 完全不同。Agent 的训练数据很大一部分是在运行过程中产生的：模型采取 Action → Environment 改变状态 → 返回 Observation → 模型继续决策。因此，Environment 本身开始承担过去 dataset 的一部分角色。

Kimi K3 对这一点描述得非常直接：其 RL 效果高度依赖丰富、多样并且能够可靠验证的 environments。为了避免模型过拟合某一种固定 Agent harness，Kimi 构造了统一的 white-box RL environment，把一个 Agent harness 拆成多个可以配置和组合的模块，包括 tool interfaces、system prompts、context management、skills、memory、subagents 等，并在训练过程中动态组合不同配置。这意味着 Environment 本身也开始成为一个可扩展的训练维度。

而 Environment 真正运行起来以后，就需要 Sandbox。因为 Coding Agent 可能执行 Shell、安装 package、修改文件、启动服务；Kernel Agent 可能调用 GPU；Web Agent 可能运行浏览器；更复杂的 Agent 甚至需要 Docker、磁盘挂载、网络或者 VM。这样的工作负载既不能直接运行在训练基础设施的宿主机上，又必须足够接近真实环境。

所以 Sandbox 面临的已经不只是简单的“隔离一段 Python 代码”，而是典型的 Infra 问题：Isolation、cold-start、snapshot、fork、pause/resume、state persistence、storage、network、resource quota、failure recovery 和 massive concurrency。

Kimi K3 给出了一个非常有代表性的真实系统。其 Post-training 和 evaluation 使用多种 sandbox runtime，包括传统 container runtime、GPU sandbox，以及基于 Firecracker microVM 的 AgentENV。Kimi 报告称，AgentENV 的 incremental checkpoint 和 resume latency 最低可以达到 133 ms 和 49 ms；它还提供 Pause/Resume、Fork 和 Snapshot 等生命周期操作。

一个尤其值得注意的数据是：

> Agent 等待模型 inference 的时间，在某些 workload 中最高可以占 Sandbox 生命周期的 98%。

因此，如果一个 sandbox 在等待模型输出时仍持续占据 CPU 与内存，资源浪费就会非常严重；AgentENV 的 Pause/Resume 因而不只是 API 设计，而直接关系到系统资源利用率。

其规模同样已经远远超过普通的“代码执行服务”。Kimi K3 报告称，在整个训练和评测过程中，共创建：51,219,741 sandboxes 1,505,678 images

并指出，其 workload 可能要求系统在几秒内创建数万个具有不同 image 的 sandbox。为此系统采用 OverlayBD、copy-on-write、page-cache optimization、P2P transport 等手段提高启动速度和运行密度。

到了这个规模，对于 long-horizon Agentic RL 而言：

> Sandbox lifecycle 本身已经成为训练吞吐的一部分。

## 4. RadixArk：进军Post-training

在 2026 年 5 月 5 日正式宣布 launch，同时宣布获得 1 亿美元 Seed 融资，post-money valuation 为 4 亿美元，由 Accel 领投、Spark Capital 联合领投，并获得 NVIDIA 的 NVentures、AMD、MediaTek、Databricks 等机构参与。RadixArk 在官方材料里把今天 AI 公司反复建设的基础设施明确列为：inference engines、RL frameworks、orchestration layers、evaluation pipelines 和 production tooling。RadixArk 的两块开源基座分别是 SGLang 和 Miles：SGLang 对应 inference，Miles 对应 reinforcement learning 与 post-training；在这两个核心之上，再提供 managed infrastructure 和 tooling。

Miles 在 2025 年 11 月发布时就明确表示，Miles建立在 slime 之上。slime 的价值恰恰是 lightweight、modular 和 researcher-friendly：Algorithm、Data、Rollout、Eval 可以解耦，研究者可以比较容易地修改 rollout logic、importance sampling 和 loss。Miles 则把重点放在另一组问题上：新硬件、大规模 MoE RL、production-grade stability、显存优化、train-inference consistency、speculative rollout、weight synchronization、debugging、resource allocation 和 GPU failure elasticity。

今天 Miles 的官方定义更加直接：enterprise-facing、forked from and co-evolving with slime。它在“slime”的基础上，在同一套开源技术树上向 production 方向延伸的一条分支，它实现了更加 Infra 的功能：fully async RL、SGLang rollout fleet routing、万亿参数级快速 weight update、低精度训练、MoE Rollout Routing Replay、fault tolerance、dashboard，以及 coding-agent environments。

## 5. Post-training 给 AI Infra 带来的真正变化

因此，我认为 Post-training 的兴起使得：

> 模型训练正在从一个相对封闭的 GPU computation pipeline，变成一个包含模型、推理引擎、真实环境、工具、奖励系统和异构计算资源的 distributed feedback system。

Pre-training 的核心问题主要是：如何高效地计算梯度。Inference 的核心问题主要是：如何高效地生成 token。而 Agentic Post-training 的问题变成：如何以足够低的成本、足够高的吞吐、足够可靠且可复现的方式，让数以万计的 Agent 持续与环境交互，并把这些 interaction 转化成训练信号。

所以 Post-training Infra 的优化对象不再只是 GPU。GPU 可能在等待 Sandbox；Sandbox 可能在等待模型 inference；模型可能在等待 Tool；Tool 可能在等待网络；Reward Model 可能成为新的 queue；超长 trajectory 可能制造 straggler；异步训练又可能带来 stale policy；MoE 则进一步引入 rollout 与 training 之间的 routing mismatch。整个系统开始变成一个真正的 distributed system。

Kimi K3 在百万 token Agentic RL 中使用 partial rollout、external KV-cache pool、动态 throttling 和 resumable sandbox，本质上都是在解决这个 distributed feedback loop 的资源利用率与状态管理问题。MiMo-V2-Flash 同样需要 Data Scheduler、Toolbox、Tool Manager、partial rollout、environment pre-warming、异步 reward computation 和 timeout recovery。RadixArk 则正在把 SGLang、Miles、orchestration、evaluation 和 managed infrastructure 组合成可以面向外部团队使用的系统。

这些案例指向的是同一个趋势：Post-training 正在从 Algorithm Stack 变成 Infrastructure Stack。

## 6. 看好 Environment × Sandbox

如果把这个趋势继续往下推，我认为 Environment / Sandbox 是 Post-training Infra 里尤其值得关注的一层。因为它恰好位于几个系统的交汇点：RL 要它产生经验，Agent 要它执行动作，Evaluation 要它复现实验，Reward 系统要它验证结果，而 Cluster Scheduler 又必须为它分配 CPU、GPU、Memory、Storage 和 Network。

这里是真正的 AI Infra 机会，不只是重新实现一个 GRPO。它可能发生在 Environment orchestration、Sandbox runtime、trajectory scheduling、rollout-training coordination、reward/evaluation pipeline、resource scheduling、observability 和 reproducibility 中任何一层。

而 Kimi K3 已经给出了一个很强的现实信号：当模型开始进行百万 token、数百乃至数千次 tool call 的 long-horizon Agent RL 时，Sandbox 生命周期、状态恢复、隔离和启动速度已经会直接影响训练吞吐。Miles 的演进则给出了另一个产业信号：一个面向生产环境的 RL framework，最终也必须开始连接 Agent Environment 与 Sandbox，而不能只停留在 Trainer 和 Rollout Engine 两端。

所以，如果过去 AI Infra 最具代表性的问题是：“如何让一万张 GPU 更高效地训练一个 Transformer？”

那么 Agent 时代，一个越来越重要的问题可能会变成：“如何让一万张 GPU 和十万个动态 Environment 一起稳定、高效、可复现地完成一次 RL training loop？”

这很可能就是下一阶段 Post-training Infrastructure 真正开始变得有意思的地方。

[^megatron]: 原论文给出了三种并行策略的组合方式和大规模训练的吞吐测量。[Megatron-LM 论文](https://arxiv.org/abs/2104.04473)

[^environment-sandbox]: Environment 定义任务状态和反馈。Sandbox 提供执行代码、文件操作和工具调用的隔离环境。

---

[小红书原帖](https://www.xiaohongshu.com/explore/6a7dec8b0000000005031639?xsec_token=YB4oGlHpS40CXWRnsihS-_Cg-D6lLSAeYclSBLQxoDr1Y=&xsec_source=pc_share)
