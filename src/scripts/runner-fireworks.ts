const ASCENT_SECONDS = 0.24;
const SPARK_SECONDS = 0.75;
const SPARK_COUNT = 18;

const LAUNCHES = [
	{ delay: 0, x: 0.24, height: 0.65 },
	{ delay: 0.19, x: 0.73, height: 0.56 },
	{ delay: 0.37, x: 0.47, height: 0.73 },
] as const;

export const FIREWORKS_SECONDS = 0.37 + ASCENT_SECONDS + SPARK_SECONDS;

export function drawRunnerFireworks(
	context: CanvasRenderingContext2D,
	seconds: number,
	width: number,
	ground: number,
	colors: readonly [string, string, string, string],
): void {
	context.save();
	for (const [index, launch] of LAUNCHES.entries()) {
		const age = seconds - launch.delay;
		if (age < 0 || age >= ASCENT_SECONDS + SPARK_SECONDS) continue;
		const x = Math.round(width * launch.x);
		const burstY = ground * (1 - launch.height);
		const color = colors[index] ?? colors[0];
		context.fillStyle = color;

		if (age < ASCENT_SECONDS) {
			const progress = age / ASCENT_SECONDS;
			const y = Math.round(burstY + (ground - burstY) * (1 - progress) ** 2);
			context.globalAlpha = 1;
			context.fillRect(x, y, 3, 3);
			context.globalAlpha = 0.52;
			context.fillRect(x - 2, y + 6, 2, 2);
			context.globalAlpha = 0.26;
			context.fillRect(x + 2, y + 10, 2, 2);
			continue;
		}

		const sparkAge = age - ASCENT_SECONDS;
		const progress = sparkAge / SPARK_SECONDS;
		const expansion = progress * (2 - progress);
		context.globalAlpha = Math.min(1, (1 - progress) * 1.6);
		for (let spark = 0; spark < SPARK_COUNT; spark++) {
			const angle = (spark / SPARK_COUNT + index * 0.07) * Math.PI * 2;
			const radius = (15 + (spark * 19 % 28)) * expansion;
			const left = Math.round(x + Math.cos(angle) * radius);
			const top = Math.round(burstY + Math.sin(angle) * radius * 0.78 + sparkAge ** 2 * 27);
			const size = spark % 3 === 0 ? 3 : 2;
			context.fillStyle = spark % 3 === 0 ? (colors[(spark + index) % colors.length] ?? colors[0]) : color;
			context.fillRect(left, top, size, size);
		}
	}
	context.restore();
}
