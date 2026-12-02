---
title: "Rollout 正在被拆开：从 NeMo RL到 Dynamo，看 Post-training Infra 的职责"
description: "NeMo RL到Dynamo演进，拆解训练、推理与执行链路，独立化Rollout基础设施。"
publishDate: "2026-08-17"
draft: false
pinned: false
tags: ["AI Infra", "后训练", "强化学习"]
---

[上一篇文章](../agentic-post-training-infra/)里，我们讨论了 Agentic RL 为什么会让 Environment 与 Sandbox Runtime 都变成独立的基础设施问题。当 Agent 开始执行代码、操作浏览器和调用工具，训练系统需要组织的不再只是一次模型生成，而是一整套持续运行的交互过程。Harness 负责驱动 Agent，Environment 承载任务状态和交互语义，Verifier 判断任务结果；真正执行代码、文件和网络操作的 Sandbox，则需要解决隔离、并发、快速启动、状态恢复和资源生命周期。

但 Environment 和 Sandbox 只是 RL post-training 执行链的一部分。对于 PPO、GRPO 等 RL post-training 方法，policy update 所需的数据并不是预先固定好的。训练过程中，需要先用 rollout policy 对一批 prompts 或 tasks 进行采样，得到 responses 或 trajectories，再根据 reward 计算 advantage，用于后续的 policy update。这个采样和执行过程，就是 rollout。NeMo Gym[^nemo-gym] 对它的定义也很直接：执行 policy、记录这一过程，最终得到一条 trajectory。

在早期以单轮 reasoning 为主的 LLM RL 中，rollout 的主体仍然很接近一次批量 generation：输入 prompt，模型生成 completion，verifier 或 reward model 给出 reward。

Agentic RL 首先从交互侧改变了这件事。模型的一次输出可能只是下一步 action，随后 Agent 调用 shell、浏览器或其他工具，Environment 改变状态并返回新的 observation，模型再继续生成。一次 rollout 因而从单轮 completion 扩展成一个长时间、多轮、带外部状态的 execution session。NeMo Gym 当前的 Agent 架构，就是围绕 session 初始化、model/tool interaction loop 和最终 verification 来组织这类执行过程。

与这种交互侧变化并行的，是模型执行侧的另一条演进。随着 RL 规模扩大，training workers 与负责 rollout generation 的 inference workers 越来越多地运行在不同 GPU 集合上，采用不同的 distributed layout，甚至使用完全不同的 execution stack。Training 可能运行在 Megatron 或 DTensor 上，而 rollout 则由 vLLM、SGLang 等 inference engine 执行。

对于短 completion，尤其是在 training 与 generation 紧密耦合时，很多细节还能够被一次 model.generate() 隐藏。随着 rollout generation 被扩展到独立的 inference fleet，这层抽象开始不够用了。模型执行侧随之出现一组新的系统问题：

> 一条 trajectory 究竟由哪一版 policy 生成？

> Trainer 更新 policy 后，几十甚至上百个 inference workers 怎样及时获得新权重？

> Training 与 rollout 使用不同的并行布局时，参数怎样重新组织和传输？

> 对于多轮 Agent 请求，如果历史前缀已经在某个 worker 上形成了可复用的 KV cache，后续请求应该怎样路由，才能尽量保留这种 locality？

> Trainer 收到的 token、logprob 和其他 metadata，又怎样准确对应 rollout 时实际执行的 behavior policy？

也就是说，两种变化正在同时发生。一方面，Agentic RL 把 rollout 从一次 completion 拉长成了带 Environment 状态的 interaction lifecycle；另一方面，Training 与 Inference 的分离，又把 rollout 变成了一个跨 GPU pool、跨并行布局、跨 execution stack 的 distributed execution problem。正是在这两个方向的共同作用下，过去隐藏在 Training Loop 内部的 rollout 开始被拆开。

过去一年 NeMo RL、NeMo Gym、ProRL / Polar，再到 Dynamo 的变化，呈现出一条越来越清晰的职责重组：与 policy version、off-policy correction、sample construction 等训练语义紧密相关的状态，仍主要由 Training Framework 管理；Harness、Environment、Sandbox 和 Tool interaction 一侧，开始形成 Agent-side Rollout Orchestration；而模型侧反复出现的 worker fleet、weight lifecycle、routing、KV / session locality、elasticity 和 fault handling，则开始汇聚成另一组 Rollout Serving Infrastructure。

Dynamo 正在进入的，正是最后这一块。

## 一、NeMo RL 的起点：Rollout 仍然属于 Training Loop

先看 NeMo RL。NeMo RL 很早就采用了 backend 解耦的设计：上层 GRPO 等算法不直接依赖具体的训练和生成实现，训练侧可以使用 DTensor，后来加入 Megatron-Core；生成则主要交给 vLLM 等 inference backend。从软件设计上看，Algorithm 和 Execution Backend 已经被分开。

但 generation 的生命周期此时仍由 Training Framework 掌握。什么时候发起 generation，什么时候计算 reward，什么时候更新 policy，什么时候 refit 新权重，什么时候重新计算 logprob，仍然由 RL loop 统一编排。

随着模型和 rollout 规模扩大，这段原本被视作“生成数据”的流程很快变重。NeMo RL v0.3 公布的 GRPO profiling 很有代表性：Llama 3.1 70B 的一个 step 总计约 147 秒，其中 policy training 约 28 秒，generation 达到 84 秒；Qwen3 32B 的总 step 为 213 秒，其中 generation 为 96 秒。Qwen3 30B-A3B 的 generation 也达到 78 秒。在这些 workload 里，generation 已经占据相当大一部分 step time。

与此同时，training 和 generation 的执行环境也开始分离。NeMo RL v0.3 支持 vLLM async engine，并在 DTensor 路径上允许 training 与 generation 使用不同的 GPU 集合。这对于两边并行策略、world size 或显存需求不兼容的场景尤其重要。

物理上的分离随即带来一批过去不明显的系统状态：Trainer 已经更新到下一版 policy 时，generation worker 是否完成了 refit？不同 worker 当前分别加载了什么版本？Megatron 的 distributed layout 怎样转换成 vLLM 所需的 layout？一次生成对应的 token probability，又能不能和训练侧重新计算出的 probability 对齐？generate() 背后的工作，已经开始超出一次模型调用能够表达的范围。

## 二、先分清两种 Policy Gap：Backend Mismatch 和 Temporal Staleness

这里有一个特别容易混淆的问题。在 RL training 和 rollout 被拆到不同 execution stack 之后，“behavior policy 和 Trainer 看到的 policy 不一致”其实可能来自两种完全不同的原因。

第一种发生在同一版权重上。NeMo RL 使用 vLLM 做 inference、使用 Megatron 或 DTensor 做 training 时，即使两边加载的是相同 policy weights，也可能因为数值精度、kernel、并行实现等差异，产生略有不同的 token probability。这属于 training-inference backend mismatch。

NeMo RL 的标准 GRPO 为此提供 importance-sampling correction，用训练侧重新计算的 token probability 除以推理侧采样时记录的 token probability，得到修正策略损失的权重。这一修正在普通 GRPO 中是可选项，当前默认值仍然是 False。

第二种问题来自异步训练。当 generation 和 training 并发进行时，一条 trajectory 可能由更早的 policy 产生。Trainer 已经走到 (\theta_t)，generator 生成这条数据时使用的却是 (\theta_{t-k})。这里出现的是 temporal staleness。

NeMo RL 当前的 Async GRPO[^async-grpo] 因此显式追踪 Generation Weight Version、Target Weight Version 和 trajectory age，并通过 max_trajectory_age_steps 控制过旧 trajectory 是否还能进入训练；Async GRPO 同时要求开启 importance–sampling correction。

两类问题最终都可能表现为“当前 Trainer 与实际 behavior distribution 存在差异”，系统含义却不相同。前者关注 execution semantics 是否一致。后者关注数据究竟来自哪个历史 policy。

与策略版本和重要性权重有关的 rollout 状态直接参与 RL objective，因此不会因为 serving 独立化就离开 Training Framework。

## 三、Agent RL 又把一次 Generation 拉长成了一个 Execution Session

Reasoning RL 放大了 generation 的长度，Agent RL 则进一步改变了 rollout 的运行形态。一个 Coding Agent 的 trajectory 可能持续数分钟甚至更久。模型生成 action，调用 shell，修改代码，执行 test，再读取环境反馈继续推理；中间还可能穿插浏览器、Sandbox、Tool Calling 和其他 Agent。这种 workload 已经很难用“输入 prompt，返回 completion”来概括。从运行时看，一次 rollout 更接近一个带状态的 execution session。

NeMo Gym 的架构已经体现了这种变化。官方设计中，NeMo Gym 是 CPU–only 的 environment layer，本身不运行 inference engine，也不持有 GPU memory。NeMo RL 中的 vLLM generation worker 暴露 OpenAI–compatible HTTP server，NeMo Gym 通过网络接口调用它，因此 Environment 不需要直接接触模型内部。

不过，这时的模型 worker 仍然属于 NeMo RL：vLLM worker 由 NeMo RL 创建，refit 也由 Training Loop 触发。NeMo Gym 分离出来的是 Environment 和 Agent interaction 的执行边界，而不是整个模型 serving lifecycle。

2026 年 3 月，ProRL Agent 又向前走了一步。它直接提出 Rollout–as–a–Service。论文指出，已有 RL infrastructure 经常把 rollout orchestration 与 training loop 耦合在一起，因此 ProRL 将完整的 agentic rollout lifecycle 封装为 API service，同时提供标准化 Sandbox，并被整合进 NeMo Gym。

两个月后，Polar 明确重写了 ProRL Agent。Polar 把现有 Agent Harness 当作黑盒，通过代理其中的模型 API 调用记录 token–level interaction，再重建 token–faithful trajectory。Rollout node 可以并行处理 runtime prewarming、agent execution、trajectory reconstruction 和 evaluation，并通过异步 endpoint 向独立 Trainer 提供结果。

Polar 在架构上追求 trainer–agnostic，但“架构无关”不等于现阶段已经拥有所有 Trainer 的成熟 bridge。当前公开仓库提供的是 demo–purpose Slime integration，NeMo RL、veRL 等更多 trainer bridge 仍列在 roadmap 中。

ProRL 和 Polar 展示出来的是一类比较明确的独立问题：Agent Rollout Orchestration。它关心 Harness 如何启动，Sandbox 如何准备，Tool 与 Environment 如何交互，一段长时间 session 如何执行，以及 interaction 怎样被记录和重建。至于模型请求最终落到哪张 GPU，则属于另一套问题。

## 四、NeMo RL 并没有因此“交出 Rollout”

看到这里，很容易形成一种过于整齐的历史叙事：NeMo RL 最初自己做 rollout，之后 ProRL/Polar 拿走 Agent execution，再由 Dynamo 接管 serving。

现实系统没有这么简单。NeMo RL 自己仍在持续建设 rollout，而且保留的恰恰是大量与算法语义紧密相关的部分。

前面提到的 Async GRPO 就是一个例子。Trajectory 来自哪个 policy version、最多允许落后几个 step、replay buffer 里哪些数据仍可使用，都会直接影响训练看到的数据分布，因此这些状态留在 Training Framework 中很自然。

MoE 场景下的 Router Replay 更能说明这一点。NeMo RL 的 R3 会记录 rollout generation 时 router 选择了哪些 experts，并在 Megatron training forward 中 replay 相同的 expert assignment，以保证 rollout、logprob computation 和 training 看到的一致。否则，两种都合法的 router implementation 也可能让同一个 token 选择不同 expert，制造出与 policy update 无关的 train – rollout mismatch。

这类状态很难简单地下沉到一个通用的 serving system，因为它们已经参与了 RL objective 的解释。所以，判断某项能力会不会从 RL Framework 中独立出来，关键不在于它是不是发生在“rollout 阶段”，而在于它对具体算法语义的依赖有多深。

Trajectory age、importance weight、Router Replay 与 sample construction 都直接影响训练；worker discovery、通用 weight transport、routing、KV locality，则更容易跨 NeMo RL、veRL、Slime 等不同框架重复出现。后面这一类能力，才有更强的基础设施下沉动力。

## 五、Dynamo 从另一端进入: 谁来管理模型侧的 Rollout Fleet?

Dynamo 最初与 RL 没有直接关系。NVIDIA 在 2025 年 3 月发布 Dynamo 时，将它定位为大规模 generative AI 的 distributed inference serving framework，重点能力包括 Prefill / Decode disaggregation、动态 GPU scheduling、KV–aware routing、跨 GPU 数据传输和多级 KV offloading。它位于 vLLM、SGLang、TensorRT–LLM 等 inference engine 之上，处理多 worker、多节点的 serving orchestration。

这套系统进入 RL 场景后，遇到了普通在线 serving 很少面对的一个约束：模型权重会在训练过程中持续变化。

2026 年 5 月，这条路线开始变得明确。5 月 6 日公开的 Dynamo 2.0 Vision 已经把 RL post–training 列为核心方向，并提出让 Dynamo 成为 veRL、Slime、NeMo RL、Prime–RL、Miles 等框架的 rollout engine。

同一份 Vision 对职责边界写得相当清楚：

> RL frameworks and teams retain ownership of algorithms and sample construction while Dynamo focuses on the serving orchestration layer.

Dynamo 希望处理的是 rollout serving contract: 接收 token IDs，返回与实际 serving 对齐的 output token IDs 和 logprobs，明确 weight/LoRA update 行为；在此基础上，再围绕 policy version、worker load、KV pressure、LoRA placement 和 topology 做 routing，并继续补上 elasticity 与 fault handling。

Dynamo 对 Agent 的定位也比较克制。当前官方 Agent 文档明确写道，Dynamo 提供 agent–aware serving features，但不接管 agent loop；prompt、tools、subagents 和 reasoning state 继续由 Harness 管理。Dynamo 使用请求携带的 metadata 改善 routing、scheduling、KV behavior 和 tracing。

因此，前面容易混在一起的两类“Rollout Infrastructure”可以先分开来看。Polar / NeMo Gym 更靠近 Agent / Environment Orchestration，Dynamo 更靠近 Model–Serving Orchestration。它们处理的是同一条 rollout execution path 上的不同部分。

## 六、Weight Lifecycle：Trainer – Serving Contract

RL rollout serving 与传统 inference serving 之间，还有一个非常特殊的接口：Weight Lifecycle。普通 serving 可以让一组 model replicas 长时间运行在固定权重上。RL 中，Trainer 每一步都可能产生新 policy。

ModelExpress 的官方文章直接用一句话概括了这种差异：

“When the weights change every Step: RL post–training.”

训练侧的 weights 可能是 DTensor / FSDP shards，也可能来自 Megatron 的 TP、PP、EP partitions；rollout worker 又有自己的 inference layout。ModelExpress 因此把 refit 设计成 receiver–driven 流程：Trainer rank 先 Publish 自己拥有的 tensors，rollout worker 根据目标 weight version Discover source，再按照自己的目标布局 Plan，最后 Pull、convert、load。

这个过程更适合被理解为一条 Trainer - Serving Contract。

<u>Trainer 是 policy 的 producer。</u>

<u>Serving side 是新 policy 的 consumer。</u>

两边之间需要解决 version、discovery、transport、reshard 和 load。

## 七、从 Vision 到 Implementation：Dynamo 开始把这条边界写进产品接口

2026 年 5 月，Dynamo 2.0 Vision 先提出了战略边界。到了 7 月 22 日发布的 Dynamo v1.3，部分想法已经进入正式 release。v1.3 的 release note 单独加入了 In-the-loop rollout serving。

其中最有代表性的是 TITO，也就是 Tokens-In / Tokens-Out。调用方可以直接输入和返回 token IDs，绕过 detokenize / retokenize，并获取 completion token IDs、logprobs 和 routed-expert captures。v1.3 同时加入 /v1/rl/workers worker discovery，以及 weight update、sleep / wake、memory release / resume 等 engine-management 能力。

这些接口直接暴露出 RL serving 与普通 inference API 的差别。面向用户的 inference service 通常关注最终响应。Trainer 则还需要知道实际生成了哪些 token、serving path 上的 logprob 是多少、哪一个 worker 完成了 generation、当前 worker 是否可以更新权重，以及某些 MoE 场景下实际经过了哪些 experts。换句话说，服务端开始承担一部分 behavior-policy execution records。

再看目前的 Dynamo v1.4.0 Stable 文档，这条边界已经写得更加直白。官方 Reinforcement Learning Overview 的标题就是：

> Use Dynamo as the rollout-serving plane for RL training systems

文档进一步把典型 RL 系统划分为 Training、Rollout serving 和 Operations 三个 plane：RL Framework 负责 training loop 和 policy update；Dynamo 的 rollout-serving plane 负责 generation routing、token / logprob data、worker discovery 和 engine control；平台栈则承担 deployment、health、capacity 与 failure management。

这一版本同时明确把 advanced routing、ModelExpress weight synchronization、fault tolerance、autoscaling，以及 token/metadata surfaces 列为 Dynamo 能够为 RL rollout 提供的能力。

不过，这个层目前仍处在形成期。

## 八、Post-training Infra 正在重新分配 Rollout 的 Ownership

把这些项目重新放在一起，整个演进会清楚很多。NeMo RL 最初需要纵向集成。算法、generation、weight refit、logprob recomputation 和 rollout state 都放在同一个框架中，才能先把端到端 RL 跑起来。

Agent workload 变复杂以后，NeMo Gym、ProRL 和 Polar 开始把 Harness、Sandbox、Environment 和长生命周期 interaction 从训练 loop 中抽出来。与此同时，NeMo RL 并没有停止管理 rollout semantics。Async policy staleness、importance correction、Router Replay 等状态继续留在训练框架，因为它们直接决定 trajectory 如何进入 objective。

Dynamo 则从 distributed inference 一侧进入同一条链路。它看到的问题是另一组：一个 rollout fleet 应该怎样路由请求，怎样识别 worker，怎样刷新 policy，怎样维护 KV / session locality，怎样随着 Trainer demand 调整 capacity，以及 worker failure 时怎样保持整条训练链路继续运转。Dynamo 2.0 Vision 已经把这些方向放进 serving orchestration 的范围，部分能力随后在 v1.3 和 v1.4 接口中落地。

于是，原本集中在 RL Framework 里的职责正在按语义拆开。Training Framework 继续拥有算法和 trajectory semantics。Agent / Environment Runtime 逐渐拥有 interaction lifecycle。Rollout Serving Infrastructure 开始管理模型侧的 distributed fleet。再往下，vLLM、SGLang、TensorRT-LLM 等 inference engine 继续处理 batching、attention、KV cache、MoE execution、CUDA Graph 和 token decode。

这些边界目前仍然相互重叠，也很可能继续变化。但 infrastructure layer 往往就是这样形成的：最初，为了跑通端到端 workload，上层系统不得不自己解决所有问题；随着规模增长，一批与具体业务逻辑关系较弱、却在不同框架中反复出现的能力开始被抽取、复用，并逐渐形成稳定接口。Post-training 的 Rollout 正在经历类似的过程。

## 九、为什么 Rollout Serving 值得成为一个独立的 Infra 方向？

判断一个系统能力是否会稳定成层，可以观察三个维度：性能目标、正确性边界和生命周期。Rollout Serving 已经在三方面都表现出独立特征。

它有自己的性能问题。Reasoning model 带来长输出，Agent workload 带来更加严重的 tail latency；KV locality、session affinity、不同长度 trajectory、heterogeneous worker pool 又进一步改变了 scheduling objective。Dynamo 的 roadmap 甚至已经开始讨论 short-context / long-context multi-pool，以及 Trainer、Inference、Environment 三方的 rate matching。

Rollout endpoint 给 Trainer 返回的不能只有最终文本。Token IDs、logprobs、policy version，以及某些场景下的 routed-expert metadata，都可能影响 Trainer 如何解释一条 trajectory。Dynamo 2.0 Vision 因此首先提出的就是更明确的 rollout serving contract。

第三是生命周期。Rollout workers 不只是加载好模型后长期运行的 replicas。新 policy 会不断到达，部分 worker 可能 stale，部分 worker 正在更新；长时间 session 又产生 KV locality；training demand 改变时还需要调整 serving capacity。

如果每个 RL Framework 都分别实现这些能力，相当于每个 Trainer 都要逐渐长出自己的 serving control plane。这正是 Dynamo 这条路线值得关注的原因。

它没有取代 NeMo RL，也不会替代 Polar、NeMo Gym，或者更下面的 vLLM / SGLang。

它正在寻找的是一个过去缺乏清晰归属的位置：Trainer 与 Inference Engine 之间，那些跨 RL Framework 反复出现的 Model-Serving Orchestration 问题，应该由谁来拥有？

从目前的项目演进看，答案正在逐渐浮现。过去由 RL Framework 纵向包办的 Rollout 正在被拆开。

- 与 behavior-policy correctness 和 training objective 高度耦合的 trajectory semantics，仍主要留在 Training Framework；
- Harness、Environment、Sandbox 和 Tool interaction 正在形成自己的 Agent Rollout Orchestration；
- worker fleet、weight lifecycle、routing、KV / session locality、elasticity 和 fault tolerance，则开始聚合成独立的 Rollout Serving Infrastructure。

所以，最近看似零散的 Async Rollout、Router Replay、TITO、Worker Discovery、Routing，其实可以放回同一条系统演进线里理解。Rollout 正在被拆成几组边界更清楚、可以独立演进的基础设施职责。而这场 ownership 的重新分配，可能才是 Post-training Infra 接下来最值得关注的变化。

[^nemo-gym]: NeMo Gym 提供 Agent 与任务环境交互并评估结果的基础设施。[NeMo Gym 项目](https://github.com/NVIDIA-NeMo/Gym)

[^async-grpo]: Trajectory age 衡量样本生成所用的策略版本落后当前训练目标多少步。[NeMo RL 项目](https://github.com/NVIDIA-NeMo/RL)

---

[小红书原帖](https://www.xiaohongshu.com/discovery/item/6a82af310000000026035bad?source=webshare&xhsshare=pc_web&xsec_token=YBxcHoOA1tlzUkufnyOTghgspBn6lM6fMW1Zipm-AKBms=&xsec_source=pc_share)
