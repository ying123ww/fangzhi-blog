import { drawRunnerFireworks, FIREWORKS_SECONDS } from "@/scripts/runner-fireworks";
import { mountRunnerScores } from "@/scripts/runner-scores";

const HEIGHT = 132;
const GROUND = 106;
const GRAVITY = 920;
const JUMP_SPEED = 317;
const START_SPEED = 150;
const MAX_SPEED = 330;
const MIN_LEAD_SECONDS = 0.56;
const AIR_START_DISTANCE = 650;
const AIR_TOP = GROUND - 68;
const AIR_HEIGHT = 52;

const palettes = {
	background: ["--runner-background", "#1a1b25"],
	line: ["--runner-line", "#494659"],
	dragon: ["--runner-dragon", "#73e0df"],
	dragonDark: ["--runner-dragon-dark", "#2c7f91"],
	crate: ["--runner-crate", "#ad677c"],
	drone: ["--runner-drone", "#d58baa"],
	energy: ["--runner-energy", "#fac568"],
} as const;

type Color = keyof typeof palettes;
type Palette = Record<Color, string>;
type State = "idle" | "playing" | "over";
type Crate = { x: number; width: number; height: number };
type Obstacle = Crate & { kind: "ground" | "air" };
type Energy = { x: number; y: number; collected: boolean };
type Rect = readonly [x: number, y: number, width: number, height: number];

const mounted = new WeakSet<HTMLElement>();

function speedAt(distance: number): number {
	return Math.min(MAX_SPEED, START_SPEED + distance * 0.038);
}

function readPalette(root: HTMLElement): Palette {
	const style = getComputedStyle(root);
	const entries = Object.entries(palettes).map(([name, [property, fallback]]) => [
		name,
		style.getPropertyValue(property).trim() || fallback,
	]);
	return Object.fromEntries(entries) as Palette;
}

function drawDragon(
	context: CanvasRenderingContext2D,
	x: number,
	feet: number,
	palette: Palette,
	flap: boolean,
	airborne: boolean,
	crouched: boolean,
) {
	context.save();
	context.translate(Math.round(x), Math.round(feet));
	const paint = (color: string, rectangles: readonly Rect[]) => {
		context.fillStyle = color;
		for (const rectangle of rectangles) context.fillRect(...rectangle);
	};
	if (crouched) {
		paint(palette.dragonDark, [
			[0, -9, 8, 3],
			[6, -7, 15, 4],
			[13, -12, 24, 10],
			[30, -11, 15, 8],
		]);
		paint(palette.dragon, [
			[4, -8, 7, 2],
			[14, -11, 19, 6],
			[26, -10, 16, 6],
			[39, -8, 6, 4],
		]);
		paint("#ed935a", [
			[27, -14, 3, 3],
			[32, -14, 3, 3],
			[30, -6, 6, 3],
		]);
		paint("#eefcf6", [[37, -9, 3, 3]]);
		paint(palette.background, [
			[39, -9, 1, 3],
			[41, -5, 4, 1],
		]);
		paint(
			palette.dragon,
			flap
				? [
						[15, -3, 7, 3],
						[26, -3, 6, 2],
					]
				: [
						[17, -3, 6, 2],
						[26, -3, 7, 3],
					],
		);
		context.restore();
		return;
	}

	paint(palette.dragonDark, [
		[0, -13, 5, 4],
		[4, -11, 6, 5],
		[8, -9, 10, 5],
		[12, -19, 23, 15],
		[26, -26, 13, 16],
		[37, -20, 7, 8],
	]);
	paint(palette.dragon, [
		[3, -13, 4, 3],
		[7, -11, 6, 3],
		[12, -17, 21, 11],
		[24, -21, 12, 12],
		[27, -26, 12, 13],
		[37, -20, 7, 5],
	]);
	if (flap) {
		paint(palette.dragonDark, [
			[11, -31, 5, 16],
			[15, -27, 6, 13],
			[20, -22, 8, 8],
		]);
		paint(palette.dragon, [
			[12, -31, 3, 12],
			[15, -27, 4, 8],
			[19, -23, 5, 6],
		]);
	} else {
		paint(palette.dragonDark, [
			[9, -22, 8, 5],
			[13, -19, 12, 6],
			[20, -15, 7, 4],
		]);
		paint(palette.dragon, [
			[9, -22, 7, 2],
			[15, -20, 9, 3],
			[20, -17, 5, 2],
		]);
	}
	paint("#ed935a", [
		[28, -30, 3, 4],
		[34, -30, 3, 4],
		[28, -13, 5, 6],
		[32, -15, 5, 3],
	]);
	paint("#eefcf6", [[35, -23, 3, 3]]);
	paint(palette.background, [
		[37, -23, 1, 2],
		[40, -16, 4, 1],
	]);
	if (airborne) {
		paint(palette.dragon, [
			[16, -7, 7, 4],
			[27, -9, 7, 4],
		]);
	} else {
		paint(
			palette.dragon,
			flap
				? [
						[17, -6, 5, 6],
						[27, -6, 8, 4],
					]
				: [
						[16, -6, 8, 4],
						[29, -6, 5, 6],
					],
		);
	}
	context.restore();
}

function drawCrate(context: CanvasRenderingContext2D, x: number, crate: Crate, palette: Palette) {
	const left = Math.round(x);
	const top = GROUND - crate.height;
	context.fillStyle = palette.crate;
	context.fillRect(left, top, crate.width, crate.height);
	context.fillStyle = palette.background;
	context.fillRect(left + 3, top + 4, crate.width - 6, crate.height - 7);
	context.fillStyle = palette.crate;
	context.fillRect(left + 5, top + 6, crate.width - 10, crate.height - 11);
	context.fillStyle = "#ed935a";
	context.fillRect(left + 2, top, 4, 2);
	context.fillRect(left + crate.width - 6, top, 4, 2);
	context.fillStyle = palette.background;
	context.fillRect(left + 5, top + 7, crate.width - 10, 2);
}

function drawDrone(context: CanvasRenderingContext2D, x: number, palette: Palette, pulse: boolean) {
	const left = Math.round(x);
	context.fillStyle = palette.drone;
	context.fillRect(left + 12, AIR_TOP, 8, 4);
	context.fillRect(left + 9, AIR_TOP + 4, 14, 8);
	context.fillRect(left, AIR_TOP + 11, 32, 9);
	context.fillRect(left + 5, AIR_TOP + 20, 22, 6);
	context.fillRect(left + 11, AIR_TOP + 26, 10, 6);
	context.fillStyle = palette.background;
	context.fillRect(left + 4, AIR_TOP + 14, 5, 3);
	context.fillRect(left + 23, AIR_TOP + 14, 5, 3);
	context.fillStyle = palette.drone;
	context.globalAlpha = pulse ? 0.58 : 0.43;
	context.fillRect(left + 10, AIR_TOP + 32, 12, AIR_HEIGHT - 32);
	context.globalAlpha = 1;
	context.fillStyle = palette.energy;
	context.fillRect(left + 14, AIR_TOP + 16, 4, 3);
	context.fillRect(left + 14, AIR_TOP + 32, 4, AIR_HEIGHT - 32);
}

function drawEnergy(context: CanvasRenderingContext2D, x: number, y: number, palette: Palette) {
	const left = Math.round(x) - 6;
	context.fillStyle = palette.energy;
	context.fillRect(left + 4, y - 7, 4, 14);
	context.fillRect(left + 2, y - 5, 8, 10);
	context.fillRect(left, y - 3, 12, 6);
	context.fillStyle = "#fff1ba";
	context.fillRect(left + 4, y - 4, 2, 5);
}

export function mountRunner(root: HTMLElement): void {
	if (mounted.has(root)) return;
	const bestOutput = root.querySelector<HTMLElement>("[data-runner-best]");
	if (!bestOutput) return;
	mounted.add(root);
	let onRecord: ((runId: string) => void) | undefined;
	const scores = mountRunnerScores(root, bestOutput, (runId) => onRecord?.(runId));

	const canvas = root.querySelector<HTMLCanvasElement>("canvas[data-runner-canvas]");
	const field = root.querySelector<HTMLButtonElement>("[data-runner-field]");
	const duckButton = root.querySelector<HTMLButtonElement>("[data-runner-duck]");
	const overlay = root.querySelector<HTMLElement>("[data-runner-overlay]");
	const scoreOutput = root.querySelector<HTMLElement>("[data-runner-score]");
	const speedOutput = root.querySelector<HTMLElement>("[data-runner-speed]");
	const status = root.querySelector<HTMLElement>("[data-runner-status]");
	if (!field || !overlay || !scoreOutput || !status) return;

	let context: CanvasRenderingContext2D | null = null;
	try {
		context = canvas?.getContext("2d", { alpha: false }) ?? null;
	} catch {
		// Some embedded browsers block canvas access entirely.
	}
	if (!context || !canvas) {
		field.disabled = true;
		field.setAttribute("aria-label", "游戏暂不可用");
		if (duckButton) duckButton.disabled = true;
		overlay.textContent = "游戏暂不可用";
		status.textContent = "当前浏览器无法显示游戏。";
		return;
	}

	let state: State = "idle";
	let palette = readPalette(root);
	let width = 300;
	let elapsed = 0;
	let distance = 0;
	let lift = 0;
	let velocity = 0;
	let collected = 0;
	let score = 0;
	let nextObstacleX = 0;
	let groundSinceDrone = 0;
	let frame: number | undefined;
	let lastTime: number | undefined;
	let obstacles: Obstacle[] = [];
	let energy: Energy[] = [];
	let windowFocused = true;
	let duckPointer: number | undefined;
	let duckHeld = false;
	const duckKeys = new Set<string>();
	let displayedSpeed = "";
	let settledRunId: string | undefined;
	let fireworksTime = 0;
	const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
	onRecord = celebrateRecord;

	const playerX = () => Math.min(62, width * 0.17);
	const isCrouched = () => duckHeld && lift === 0;
	const speed = () => {
		const visibleLead = width - playerX() - 40;
		return Math.min(speedAt(distance), Math.max(START_SPEED, visibleLead / MIN_LEAD_SECONDS));
	};
	const isCelebrating = () => root.dataset.celebration === "fireworks";

	function shouldAnimateCelebration(): boolean {
		if (reducedMotion?.matches !== false || document.hidden || !windowFocused) return false;
		const bounds = field!.getBoundingClientRect();
		return (
			bounds.width > 0 &&
			bounds.height > 0 &&
			bounds.right > 0 &&
			bounds.left < window.innerWidth &&
			bounds.bottom > 0 &&
			bounds.top < window.innerHeight
		);
	}

	function celebrateRecord(runId: string) {
		if (state !== "over" || settledRunId !== runId || root.dataset.celebration) return;
		fireworksTime = 0;
		lastTime = undefined;
		if (shouldAnimateCelebration()) root.dataset.celebration = "fireworks";
		else showRecordMessage();
		draw();
		schedule();
	}

	function showRecordMessage() {
		root.dataset.celebration = "message";
		status!.textContent = `达到全站最高纪录。congratulation! 本局得分 ${score}。`;
	}

	function updateDuck() {
		duckHeld = state === "playing" && (duckKeys.size > 0 || duckPointer !== undefined);
		root.dataset.ducking = String(duckHeld);
		duckButton?.setAttribute("aria-pressed", String(duckHeld));
	}

	function clearDuck() {
		const pointer = duckPointer;
		duckPointer = undefined;
		duckKeys.clear();
		if (pointer !== undefined && duckButton?.hasPointerCapture(pointer)) {
			duckButton.releasePointerCapture(pointer);
		}
		updateDuck();
	}

	const setState = (next: State) => {
		state = next;
		root.dataset.state = state;
		field.setAttribute(
			"aria-label",
			state === "playing" ? "跳跃" : state === "idle" ? "开始游戏" : "再来一次",
		);
		overlay.textContent = state === "over" ? "再来一次" : "开始游戏";
		if (duckButton) duckButton.disabled = state !== "playing";
		if (state !== "playing") clearDuck();
	};

	function updateScore() {
		const nextScore = Math.floor(elapsed * 10) + collected * 25;
		if (nextScore === score) return;
		score = nextScore;
		scoreOutput!.textContent = String(score);
	}

	function updateSpeed() {
		const nextSpeed = `${(speed() / START_SPEED).toFixed(1)}×`;
		if (nextSpeed === displayedSpeed) return;
		displayedSpeed = nextSpeed;
		if (speedOutput) speedOutput.textContent = displayedSpeed;
	}

	function draw() {
		context!.fillStyle = palette.background;
		context!.fillRect(0, 0, width, HEIGHT);
		context!.fillStyle = palette.line;
		context!.globalAlpha = 0.4;
		for (const y of [24, 49, 74, 99]) context!.fillRect(0, y, width, 1);
		const gridOffset = (distance * 0.35) % 25;
		for (let x = -gridOffset; x <= width; x += 25) {
			context!.fillRect(Math.round(x), 24, 1, 76);
		}
		context!.globalAlpha = 1;
		context!.fillRect(0, GROUND, width, 2);
		for (let x = -(distance % 28); x < width; x += 28) {
			context!.fillRect(Math.round(x), GROUND + 8, 12, 1);
			context!.fillRect(Math.round(x + 5), GROUND + 15, 5, 1);
		}

		if (state === "idle") {
			const sampleX = Math.max(playerX() + 55, width * 0.73);
			drawCrate(context!, sampleX, { x: sampleX, width: 20, height: 21 }, palette);
			drawEnergy(context!, sampleX + 10, GROUND - 49, palette);
		} else {
			for (const obstacle of obstacles) {
				const x = obstacle.x - distance;
				if (obstacle.kind === "ground") drawCrate(context!, x, obstacle, palette);
				else drawDrone(context!, x, palette, Math.floor(elapsed * 6) % 2 === 0);
			}
			for (const item of energy) {
				if (!item.collected) drawEnergy(context!, item.x - distance, item.y, palette);
			}
		}

		const flap = state !== "idle" && Math.floor(elapsed * 9) % 2 === 0;
		drawDragon(context!, playerX(), GROUND - lift, palette, flap, lift > 0, isCrouched());
		if (isCelebrating()) {
			context!.globalAlpha = 0.44;
			context!.fillStyle = palette.background;
			context!.fillRect(0, 0, width, HEIGHT);
			context!.globalAlpha = 1;
			drawRunnerFireworks(context!, fireworksTime, width, GROUND, [
				palette.energy,
				palette.dragon,
				palette.drone,
				palette.crate,
			]);
		}
	}

	function resize() {
		const bounds = canvas!.getBoundingClientRect();
		if (bounds.width <= 0 || bounds.height <= 0) return;
		width = (bounds.width * HEIGHT) / bounds.height;
		const ratio = Math.min(window.devicePixelRatio || 1, 3);
		const physicalWidth = Math.max(1, Math.round(bounds.width * ratio));
		const physicalHeight = Math.max(1, Math.round(bounds.height * ratio));
		if (canvas!.width !== physicalWidth) canvas!.width = physicalWidth;
		if (canvas!.height !== physicalHeight) canvas!.height = physicalHeight;
		context!.setTransform(physicalWidth / width, 0, 0, physicalHeight / HEIGHT, 0, 0);
		context!.imageSmoothingEnabled = false;
		updateSpeed();
		draw();
	}

	function populate() {
		while (nextObstacleX < distance + width + 32) {
			const canFly = nextObstacleX - playerX() >= AIR_START_DISTANCE && groundSinceDrone > 0;
			if (canFly && (groundSinceDrone >= 3 || Math.random() < 0.35)) {
				obstacles.push({ kind: "air", x: nextObstacleX, width: 32, height: AIR_HEIGHT });
				groundSinceDrone = 0;
			} else {
				const crate = {
					kind: "ground" as const,
					x: nextObstacleX,
					width: 16 + Math.floor(Math.random() * 6) * 2,
					height: 16 + Math.floor(Math.random() * 7) * 2,
				};
				obstacles.push(crate);
				energy.push({ x: crate.x + crate.width / 2, y: GROUND - 49, collected: false });
				groundSinceDrone++;
			}
			// Preserve recovery time between obstacles even as the track accelerates.
			nextObstacleX += speedAt(nextObstacleX) * (1.18 + Math.random() * 0.32);
		}
	}

	function advance(seconds: number) {
		elapsed += seconds;
		distance += speed() * seconds;
		if (duckHeld) velocity = lift > 0 ? Math.min(velocity, -370) : 0;
		if (lift > 0 || velocity > 0) {
			const gravity = duckHeld ? GRAVITY * 1.7 : GRAVITY;
			lift = Math.max(0, lift + (velocity - (gravity * seconds) / 2) * seconds);
			velocity = lift > 0 ? velocity - gravity * seconds : 0;
		}
		populate();
		while (obstacles[0] && obstacles[0].x + obstacles[0].width < distance) obstacles.shift();
		while (energy[0] && energy[0].x + 6 < distance) energy.shift();

		const x = playerX();
		const feet = GROUND - lift;
		const left = x + 12;
		const right = x + 40;
		const top = feet - (isCrouched() ? 11 : 23);
		const bottom = feet - 3;
		for (const item of energy) {
			const itemX = item.x - distance;
			if (
				!item.collected &&
				left < itemX + 6 &&
				right > itemX - 6 &&
				top < item.y + 7 &&
				bottom > item.y - 7
			) {
				item.collected = true;
				collected++;
			}
		}
		updateScore();
		updateSpeed();

		for (const obstacle of obstacles) {
			const obstacleX = obstacle.x - distance;
			const obstacleTop = obstacle.kind === "air" ? AIR_TOP : GROUND - obstacle.height;
			const edgePadding = obstacle.kind === "air" ? 8 : 2;
			if (
				left < obstacleX + obstacle.width - edgePadding &&
				right > obstacleX + edgePadding &&
				top < obstacleTop + obstacle.height - 1 &&
				bottom > obstacleTop + 2
			) {
				setState("over");
				const hint = obstacle.kind === "air" ? "飞行障碍需要按住蹲下通过。" : "地面障碍需要跳过。";
				status!.textContent = `游戏结束。本局得分 ${score}。${hint}`;
				settledRunId = scores.submit(score);
				break;
			}
		}
	}

	function tick(timestamp: number) {
		frame = undefined;
		if (document.hidden || !windowFocused) return;
		const seconds = lastTime === undefined ? 0 : (timestamp - lastTime) / 1000;
		lastTime = timestamp;
		if (state === "playing" && seconds > 0) {
			advance(Math.min(0.035, seconds));
		} else if (isCelebrating()) {
			fireworksTime += seconds;
			if (fireworksTime >= FIREWORKS_SECONDS || !shouldAnimateCelebration()) {
				showRecordMessage();
			}
		}
		draw();
		schedule();
	}

	function schedule() {
		if (
			frame === undefined &&
			(state === "playing" || isCelebrating()) &&
			!document.hidden &&
			windowFocused
		) {
			frame = requestAnimationFrame(tick);
		}
	}

	function act() {
		if (state === "playing") {
			if (!duckHeld && lift === 0 && velocity === 0) velocity = JUMP_SPEED;
			return;
		}

		settledRunId = undefined;
		delete root.dataset.celebration;
		elapsed = distance = lift = velocity = collected = score = 0;
		obstacles = [];
		energy = [];
		groundSinceDrone = 0;
		nextObstacleX = playerX() + 172;
		lastTime = undefined;
		scoreOutput!.textContent = "0";
		updateSpeed();
		populate();
		setState("playing");
		scores.start();
		status!.textContent = "游戏开始。空格或向上键跳跃，按住向下键或 S 蹲下。";
		draw();
		schedule();
	}

	function onKeyDown(event: KeyboardEvent) {
		if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
			return;
		const key = event.key.toLowerCase();
		const holdsDuck =
			key === "arrowdown" ||
			key === "s" ||
			(event.target === duckButton && (key === " " || key === "enter"));
		if (holdsDuck ? state !== "playing" : key !== " " && key !== "arrowup") return;
		if (event.target !== field && event.target !== duckButton) {
			if (event.target !== document.body && event.target !== document.documentElement) return;
			const bounds = field!.getBoundingClientRect();
			if (bounds.bottom <= 0 || bounds.top >= window.innerHeight || bounds.width === 0) return;
		}
		event.preventDefault();
		if (event.repeat) return;
		if (holdsDuck) {
			duckKeys.add(key);
			updateDuck();
		} else {
			act();
		}
	}

	function releaseDuckPointer(event: PointerEvent) {
		if (event.pointerId !== duckPointer) return;
		duckPointer = undefined;
		updateDuck();
	}

	function pause() {
		if (state === "playing") scores.checkpoint(score);
		lastTime = undefined;
		if (frame !== undefined) cancelAnimationFrame(frame);
		frame = undefined;
		clearDuck();
		const wasCelebrating = isCelebrating();
		if (wasCelebrating) showRecordMessage();
		if (wasCelebrating || state === "playing") draw();
	}

	field.addEventListener("click", act);
	duckButton?.addEventListener("pointerdown", (event) => {
		if (state !== "playing" || event.button !== 0 || duckPointer !== undefined) return;
		event.preventDefault();
		duckPointer = event.pointerId;
		try {
			duckButton.setPointerCapture(event.pointerId);
		} catch {
			// The window listeners still release the button if capture is unavailable.
		}
		updateDuck();
	});
	duckButton?.addEventListener("lostpointercapture", releaseDuckPointer);
	window.addEventListener("pointerup", releaseDuckPointer);
	window.addEventListener("pointercancel", releaseDuckPointer);
	document.addEventListener("keydown", onKeyDown);
	document.addEventListener("keyup", (event) => {
		if (duckKeys.delete(event.key.toLowerCase())) updateDuck();
	});
	root.addEventListener("focusout", (event) => {
		if (!root.contains(event.relatedTarget as Node | null) && duckKeys.size > 0) {
			duckKeys.clear();
			updateDuck();
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden) pause();
		else schedule();
	});
	window.addEventListener("blur", () => {
		windowFocused = false;
		pause();
	});
	window.addEventListener("pagehide", pause);
	window.addEventListener("pageshow", (event) => {
		if (!event.persisted) return;
		windowFocused = document.hasFocus();
		schedule();
	});
	window.addEventListener("focus", () => {
		windowFocused = true;
		schedule();
	});
	window.addEventListener("resize", resize);
	if (typeof ResizeObserver === "function") new ResizeObserver(resize).observe(canvas);
	const redrawTheme = () => {
		palette = readPalette(root);
		draw();
	};
	if (typeof MutationObserver === "function") {
		new MutationObserver(redrawTheme).observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "class"],
		});
	} else {
		document.addEventListener("theme-applied", redrawTheme);
	}

	setState("idle");
	scoreOutput.textContent = "0";
	updateSpeed();
	status.textContent = "点击跑道，或按空格键、向上键开始。";
	resize();
}
