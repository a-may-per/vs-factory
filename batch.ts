// vs-factory 批量短视频矩阵生产流水线 (Batch Short-Video Factory)
// 支持一键批量生产 Music-Ball（corridor 琴键回廊 / hopper 重力跳台 / rings 破壁圆环）与 Duel（红蓝擂台对战）1080×1920 竖屏成片，
// 支持：
//   1. 单首长歌自动拆条（--song ./full_song.mp3 --count 3）：自动识别整首歌能量最高的 N 个高潮/副歌片段，一首歌批量切出多条爆款视频！
//   2. 指定音乐片段（--song ./my.mp3 --clip 00:42-00:57 或 --start 42 --duration 15）：精准截取指定时间段并自动淡入淡出+重算节拍轴。
//   3. 外部曲库目录扫描（--audio-dir ./songs --count 10）：扫描目录下所有 mp3/wav/m4a/flac/mp4，自动提取每首歌的高潮片段批量成片。
//   4. 无外部音乐时自动使用内置 4 大无版权电音合成器。
import { mkdirSync, readdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { renderMusicBallVideo } from "./music-ball/src/render.ts";
import { prepareAudioClip, analyzeAudioAxis } from "./music-ball/src/audio-clip.ts";
import {
  BALL_SKIN_IDS,
  BALL_SKIN_NAMES,
  THEME_IDS,
  THEMES,
  VIRAL_HOOKS,
  type BallSkinId,
  type MusicBallMode,
  type ThemeId,
} from "./music-ball/src/themes.ts";
import {
  SYNTH_GENRE_LIST,
  SYNTH_GENRES,
  generateSynthSongAndAxis,
  type SynthGenre,
} from "./music-ball/src/synth-song.ts";
import { simulate } from "./duel/src/sim.ts";
import { CURATED_ALL_MATCHUPS } from "./duel/src/fighters.ts";
import { renderDuel } from "./duel/src/render.ts";
import { SIEGE_MAPS, SIEGE_MAP_IDS } from "./siege/src/config.ts";
import { renderSiegeVideo } from "./siege/src/render.ts";

function getFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return undefined;
}

export interface BatchItemMetadata {
  index: number;
  id: string;
  workflow: "music-ball" | "duel" | "siege";
  mode: string;
  outMp4: string;
  resolution: "1080x1920";
  durationSec: number;
  seed: number;
  theme: string;
  skinOrMatchup: string;
  bgmInfo: string;
  publishTitle: string;
  pinnedComment: string;
  hashtags: string[];
}

const PROJ_ROOT = dirname(fileURLToPath(import.meta.url));
const workflow = (getFlag("--workflow") ?? "music-ball") as "music-ball" | "duel" | "siege" | "all";
const count = Math.max(1, Number(getFlag("--count") ?? 3) || 3);
const modeFilter = (getFlag("--mode") ?? "all") as MusicBallMode | "all" | "viral" | "legacy" | "all6";
const outDir = getFlag("--out-dir") ?? join(PROJ_ROOT, "output/batch");
const audioDir = getFlag("--audio-dir");
const singleSong = getFlag("--song");
const clipFlag = getFlag("--clip");
const startFlag = getFlag("--start");
const titleFlag = getFlag("--title");
const durationSec = Math.max(6, Number(getFlag("--duration") ?? 14) || 14);
const baseSeed = Number(getFlag("--seed") ?? 101) || 101;

mkdirSync(outDir, { recursive: true });

// 收集外部音乐池（支持 --song 单曲多切，或 --audio-dir 目录扫描）
const externalSongs: string[] = [];
if (singleSong && existsSync(singleSong)) {
  externalSongs.push(singleSong);
}
if (audioDir && existsSync(audioDir)) {
  for (const name of readdirSync(audioDir)) {
    if (/\.(mp3|wav|m4a|flac|ogg|mp4|mov)$/i.test(name)) {
      externalSongs.push(join(audioDir, name));
    }
  }
}

const modesPool: MusicBallMode[] = modeFilter === "all" || modeFilter === "viral"
  ? ["maze", "staircase", "pendulum"]
  : modeFilter === "legacy"
    ? ["corridor", "hopper", "rings"]
    : modeFilter === "all6"
      ? ["maze", "staircase", "pendulum", "corridor", "hopper", "rings"]
      : [modeFilter];

const manifest: BatchItemMetadata[] = [];

console.log(`============================================================`);
console.log(`🚀 vs-factory 批量短视频生产工厂启动`);
console.log(`   工作流: ${workflow} | 计划产出: ${count} 条 | 输出目录: ${outDir}`);
if (externalSongs.length > 0) {
  console.log(`   外部曲库: 已加载 ${externalSongs.length} 首音频（支持指定片段截取 & 自动副歌高潮提取）`);
}
console.log(`============================================================`);

for (let i = 0; i < count; i++) {
  const seed = baseSeed + i * 37;
  const activeWorkflow: "music-ball" | "duel" | "siege" =
    workflow === "all"
      ? (["music-ball", "siege", "duel"] as const)[i % 3]
      : workflow;

  if (activeWorkflow === "music-ball") {
    const mode = modesPool[i % modesPool.length];
    const themeId: ThemeId = THEME_IDS[i % THEME_IDS.length];
    const skinId: BallSkinId = BALL_SKIN_IDS[(i * 2) % BALL_SKIN_IDS.length];
    const genre: SynthGenre = SYNTH_GENRE_LIST[i % SYNTH_GENRE_LIST.length];
    const hooks = VIRAL_HOOKS[mode];
    const hookText = hooks[i % hooks.length];

    const id = `mb_${String(i + 1).padStart(2, "0")}_${mode}_${themeId}`;
    const outMp4 = join(outDir, `${id}.mp4`);
    const wavPath = join(tmpdir(), `batch_mb_${seed}.wav`);
    const axisPath = join(tmpdir(), `batch_mb_${seed}.json`);

    let bgmLabel = "";
    let songTitleForHud = titleFlag;
    let actualDuration = durationSec;

    if (externalSongs.length > 0) {
      const song = externalSongs[i % externalSongs.length];
      // 当只传入 1 首长歌且未锁死 --clip/--start 时，自动按序提取第 0, 1, 2... 高能量副歌片段，实现“一歌多切”！
      const segIdx = Math.floor(i / externalSongs.length);
      const clipMeta = prepareAudioClip(song, wavPath, {
        clip: clipFlag,
        start: startFlag,
        duration: durationSec,
        autoClimax: true,
        segmentIndex: segIdx,
        totalSegments: Math.ceil(count / externalSongs.length),
        defaultClipDuration: durationSec,
      });
      analyzeAudioAxis(wavPath, axisPath, join(dirname(fileURLToPath(import.meta.url)), "music-ball"));
      songTitleForHud = titleFlag ?? clipMeta.title;
      bgmLabel = `${songTitleForHud} [${clipMeta.startSec.toFixed(1)}s-${clipMeta.endSec.toFixed(1)}s]`;
      actualDuration = clipMeta.durationSec + 0.9;
    } else {
      const synthInfo = generateSynthSongAndAxis(wavPath, axisPath, {
        genre,
        seed,
        durationSec,
      });
      songTitleForHud = titleFlag ?? SYNTH_GENRES[genre].title;
      bgmLabel = `${SYNTH_GENRES[genre].title} (${synthInfo.tempo} BPM)`;
      actualDuration = synthInfo.durationSec + 0.9;
    }

    console.log(`\n[${i + 1}/${count}] 正在渲染 Music-Ball (${mode}) | 曲目:${bgmLabel} | 主题:${THEMES[themeId].name} ...`);
    await renderMusicBallVideo(axisPath, wavPath, outMp4, {
      seed,
      mode,
      theme: themeId,
      skin: skinId,
      hookText,
      songTitle: songTitleForHud,
      aspect: "9:16",
    });

    const modeCn = mode === "maze"
      ? "弹跳方块音符迷宫"
      : mode === "staircase"
        ? "水晶阶梯八音盒"
        : mode === "pendulum"
          ? "同心星弧激光竖琴"
          : mode === "corridor"
            ? "赛博琴键回廊"
            : mode === "hopper"
              ? "重力音阶跳台"
              : "破壁同心圆环";

    manifest.push({
      index: i + 1,
      id,
      workflow: "music-ball",
      mode,
      outMp4,
      resolution: "1080x1920",
      durationSec: Number(actualDuration.toFixed(1)),
      seed,
      theme: THEMES[themeId].name,
      skinOrMatchup: BALL_SKIN_NAMES[skinId],
      bgmInfo: bgmLabel,
      publishTitle: `【${modeCn}】${hookText.replace(/[★⚡♫]/g, "").trim()}！${bgmLabel} 全连击实机挑战`,
      pinnedComment: "你想听哪首歌或者哪个时间段的专属踩点挑战？评论区留言【歌名+秒数】，下期直接安排！🎧",
      hashtags: ["#音乐小球", "#卡点视频", "#强迫症极度舒适", "#解压视频", "#节奏大师", `#${modeCn}`],
    });
  } else if (activeWorkflow === "siege") {
    const mapId = SIEGE_MAP_IDS[i % SIEGE_MAP_IDS.length];
    const mapCfg = SIEGE_MAPS[mapId];
    const id = `siege_${String(i + 1).padStart(2, "0")}_${mapId}_s${seed}`;
    const outMp4 = join(outDir, `${id}.mp4`);

    console.log(`\n[${i + 1}/${count}] 正在模拟并渲染 Siege 窄口死守 (${mapCfg.name}, seed=${seed}) ...`);
    const stats = await renderSiegeVideo({
      mapId,
      seed,
      durationSec: 19,
      outMp4,
      hookTitle: mapCfg.hookTitle,
    });

    manifest.push({
      index: i + 1,
      id,
      workflow: "siege",
      mode: mapId,
      outMp4,
      resolution: "1080x1920",
      durationSec: stats.durationSec,
      seed,
      theme: mapCfg.name,
      skinOrMatchup: `绿点特种小队 (${stats.aliveGreens}/${stats.totalGreens} 幸存) vs ${stats.kills} 感染红点`,
      bgmInfo: "程序化战地电子脉冲 + 枪炮ASMR",
      publishTitle: `【丧尸围城推演】${mapCfg.hookTitle} 最终歼灭 ${stats.kills} 感染体！`,
      pinnedComment: mapCfg.pinnedComment,
      hashtags: ["#丧尸模拟", "#沙盒推演", "#电子斗蛐蛐", "#解压视频", "#策略塔防", `#${mapCfg.name}`],
    });
  } else {
    const preset = CURATED_ALL_MATCHUPS[i % CURATED_ALL_MATCHUPS.length];
    let bestSeed = seed;
    let bestScore = -1e9;
    let bestEvents = simulate(preset.fighterA, preset.fighterB, seed, 55);
    for (let k = 0; k < 24; k++) {
      const candSeed = seed + k * 17;
      const evs = simulate(preset.fighterA, preset.fighterB, candSeed, 55);
      const endEvC = evs.find(e => e.type === "end") as any;
      const durC = endEvC?.duration ?? 55;
      const winnerC = endEvC?.winner ?? "A";
      let hpA = preset.fighterA.maxHp;
      let hpB = preset.fighterB.maxHp;
      for (const ev of evs as any[]) {
        if ((ev.type === "damage" || ev.type === "heal") && typeof ev.hp === "number") {
          if (ev.id === "A") hpA = ev.hp;
          if (ev.id === "B") hpB = ev.hp;
        }
      }
      const winMax = winnerC === "A" ? preset.fighterA.maxHp : preset.fighterB.maxHp;
      const winPct = ((winnerC === "A" ? hpA : hpB) / Math.max(1, winMax)) * 100;
      const inSweet = durC >= 20.0 && durC <= 23.4;
      const sc = (inSweet ? 60 : -Math.abs(durC - 21.8) * 12) - winPct * 2.5;
      if (sc > bestScore) {
        bestScore = sc;
        bestSeed = candSeed;
        bestEvents = evs;
      }
    }

    const id = `duel_${String(i + 1).padStart(2, "0")}_${preset.id}_s${bestSeed}`;
    const eventsPath = join(outDir, `${id}.jsonl`);
    const outMp4 = join(outDir, `${id}.mp4`);
    const outCover = join(outDir, `${id}_cover_3x4.png`);

    console.log(`\n[${i + 1}/${count}] 正在渲染 V4.0 Duel 丝血绝杀对局 (${preset.title}, seed=${bestSeed}) ...`);
    writeFileSync(eventsPath, bestEvents.map(e => JSON.stringify(e)).join("\n"));
    await renderDuel(eventsPath, outMp4, { coldOpen: true, bgm: true, hookText: preset.hook, coverPath: outCover });
    try {
      unlinkSync(eventsPath);
    } catch {
      // ignore
    }

    const endEv = bestEvents.find(e => e.type === "end") as any;
    const winnerName = endEv?.winner === "A" ? preset.fighterA.name : preset.fighterB.name;

    manifest.push({
      index: i + 1,
      id,
      workflow: "duel",
      mode: "arena-duel-v4",
      outMp4,
      resolution: "1080x1920",
      durationSec: Number(((endEv?.duration ?? 21.5) + 0.64).toFixed(1)),
      seed: bestSeed,
      theme: "暗黑霓虹几何竞技场",
      skinOrMatchup: preset.title,
      bgmInfo: "五声音阶律动电音 + 粒子碰撞打击音效",
      publishTitle: `${preset.fighterA.name} VS ${preset.fighterB.name}！${preset.hook} 看到最后谁赢了？`,
      pinnedComment: `开局你押谁赢？恭喜【${winnerName}】丝血绝杀翻盘！下期想看哪两个机制对决？评论区点播安排！🔥`,
      hashtags: ["#小球碰撞", "#物理模拟", "#解压视频", "#电子斗蛐蛐", `#${preset.fighterA.name}`, `#${preset.fighterB.name}`],
    });
  }
}

const manifestPath = join(outDir, "batch_manifest.json");
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

const mdLines: string[] = [
  "# 🎬 `vs-factory` 批量短视频产出与发布文案清单",
  "",
  `| # | 工作流 / 模式 | 成片文件 | 分辨率 | 时长 | 视觉主题 & 皮肤/阵容 | 配乐 / 片段 |`,
  `| :--- | :--- | :--- | :--- | :--- | :--- | :--- |`,
  ...manifest.map(
    m =>
      `| ${m.index} | \`${m.workflow}\` / \`${m.mode}\` | \`${m.outMp4}\` | \`${m.resolution}\` | \`${m.durationSec}s\` | ${m.theme} · ${m.skinOrMatchup} | ${m.bgmInfo} |`,
  ),
  "",
  "## 📋 平台一键发布标题与互动话术",
  "",
  ...manifest.flatMap(m => [
    `### ${m.index}. \`${m.id}.mp4\``,
    `- **发布标题**：${m.publishTitle}`,
    `- **置顶评论话术**：${m.pinnedComment}`,
    `- **推荐话题标签**：\`${m.hashtags.join(" ")}\``,
    "",
  ]),
];
const mdPath = join(outDir, "batch_publish_sheet.md");
writeFileSync(mdPath, mdLines.join("\n"));

console.log(`\n✅ 批量生产全部完成！共生成 ${manifest.length} 条 1080×1920 竖屏短视频：`);
console.log(`   - 元数据清单: ${manifestPath}`);
console.log(`   - 发布文案表: ${mdPath}`);
