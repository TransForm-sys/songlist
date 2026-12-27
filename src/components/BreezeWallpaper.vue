<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import characterUrl from '../assets/breeze/char.webp'

const props = defineProps<{ loading: boolean }>()
const detailed = ref(false)

// 先用合成图占位。确认使用默认壁纸后再请求分层素材，人物就绪后切换，歌单无需等待。
watch(() => props.loading, async (loading) => {
  if (loading) return
  const character = new Image()
  character.src = characterUrl
  try {
    await character.decode()
    detailed.value = true
  } catch {
    // 高清图下载失败时继续使用合成图。
  }
}, { immediate: true })

// 图层位置按同一张 1440 × 810 画布换算，缩放时保持发根与人物对齐。
const layers = [
  { name: 'left', x: 78, y: 357, width: 382, ratio: '384/468' },
  { name: 'locks', x: 555, y: 272, width: 825, ratio: '820/584' },
  { name: 'silk', x: 595, y: 313, width: 733, ratio: '750/516' },
  { name: 'char', x: 65, y: -6, width: 884, ratio: '1600/1550' },
  { name: 'bank', x: -58, y: 473, width: 595, ratio: '665/450' },
  { name: 'spray', x: 125, y: 491, width: 578, ratio: '690/467' },
  { name: 'near', x: -129, y: 554, width: 535, ratio: '460/312' },
]

// 固定花瓣和星光的初始分布，负延时让首帧就有飘落效果。
let seed = 8632
function range(min: number, max: number) {
  seed = (seed * 16807) % 2147483647
  return min + ((max - min) * seed) / 2147483647
}

function timing(seconds: number) {
  return { '--travel': seconds + 's', '--delay': -range(0, seconds) + 's' }
}

const palette = ['#a7cfff', '#ffe293', '#c7baff', '#ffd5e2', '#fff0b3']
const petals = Array.from({ length: 29 }, (_, index) => {
  const close = index % 7 === 0
  return {
    close,
    style: {
      top: range(-10, 80) + '%',
      opacity: range(0.72, 0.99),
      ...timing(close ? range(10, 15) : range(15, 26)),
      '--size': (close ? range(21, 32) : range(11, 20)) + 'px',
      '--fall': range(10, 45) + 'vh',
      '--lift': range(1.3, 6) + 'vh',
      '--flutter': range(1.4, 3.5) + 's',
      '--spin': range(4.6, 10) + 's',
      '--tint': palette[index % palette.length],
    },
  }
})

const glints = Array.from({ length: 27 }, () => {
  const size = range(1, 3.8) + 'px'
  return {
    top: range(7, 104) + '%',
    left: range(-4, 98) + '%',
    width: size,
    height: size,
    ...timing(range(3, 8)),
  }
})

const paused = ref(document.hidden)
function syncMotion() {
  paused.value = document.hidden
}
onMounted(() => document.addEventListener('visibilitychange', syncMotion))
onUnmounted(() => document.removeEventListener('visibilitychange', syncMotion))
</script>

<template>
  <div class="breeze" :class="{ 'is-preview': !detailed }" aria-hidden="true" :data-paused="paused || undefined">
    <div class="breeze-art">
      <div
        v-for="layer in loading ? [] : layers"
        :key="layer.name"
        class="breeze-piece"
        :class="'breeze-' + layer.name"
        :style="{
          left: (layer.x / 1440) * 100 + '%',
          '--y': (layer.y / 810) * 100 + '%',
          width: (layer.width / 1440) * 100 + '%',
          aspectRatio: layer.ratio,
        }"
      />
    </div>
    <div v-if="!loading" class="breeze-piece breeze-edge" />
    <div
      v-for="(petal, index) in petals"
      :key="index"
      class="breeze-petal"
      :class="{ 'breeze-close': petal.close }"
      :style="petal.style"
    >
      <i />
    </div>
    <div v-for="(style, index) in glints" :key="index" class="breeze-glint" :style="style" />
  </div>
</template>

<style>
.breeze {
  position: fixed;
  inset: 0;
  overflow: hidden;
  isolation: isolate;
  pointer-events: none;
  user-select: none;
  background: #393c73 url("../assets/breeze/dusk.webp") left center / cover no-repeat;
}
:root[data-theme="light"] .breeze {
  background-color: #b3daf4;
  background-image: url("../assets/breeze/day.webp");
}
.breeze::after {
  content: "";
  position: absolute;
  inset: 0;
  background: linear-gradient(178deg, #19154224, transparent 48%, #26225329),
              radial-gradient(ellipse at 37% 47%, transparent 38%, #15134335);
}
:root[data-theme="light"] .breeze::after {
  background: linear-gradient(165deg, #fff5dc26, transparent 65%, #617dc31a);
}
.breeze-art {
  position: absolute;
  aspect-ratio: 16 / 9;
  bottom: 0;
  transform: translateX(-34%);
  left: calc((100% - var(--side-width) - 16px) * .50);
  height: min(100%, max(86vh, (100vw - var(--side-width) - 16px) * .94));
}
.breeze-piece {
  position: absolute;
  top: var(--y, auto);
  background: center / 100% 100% no-repeat;
}
.breeze-left {
  background-image: url("../assets/breeze/left.webp");
  transform-origin: 78% 11%;
  animation: breeze-curl 6.6s ease-in-out -1.7s infinite;
}
.breeze-locks {
  background-image: url("../assets/breeze/locks.webp");
  transform-origin: 12% 20%;
  animation: breeze-wave 7.6s ease-in-out -2.3s infinite;
}
.breeze-silk {
  background-image: url("../assets/breeze/silk.webp");
  transform-origin: 8% 16%;
  animation: breeze-fly 7.6s ease-in-out -1.8s infinite;
}
.breeze-char {
  background-image: url("../assets/breeze/char.webp");
  transform-origin: 50% 91%;
  animation: breeze-breathe 9.6s ease-in-out -1.3s infinite;
}

/* 羽毛与眼部都按人物原画 1600 × 1550 定位，跟随肩颈一起移动。 */
.breeze-char::before {
  content: "";
  position: absolute;
  left: 55%;
  top: calc(100% * 40 / 1550);
  width: 20%;
  aspect-ratio: 1;
  background: url("../assets/breeze/plume.webp") center / contain no-repeat;
  transform-origin: 27% 91%;
  animation: breeze-plume 7.6s ease-in-out -2s infinite;
}

.breeze-char::after {
  content: "";
  position: absolute;
  left: 36.25%;
  top: calc(100% * 636 / 1550);
  width: 22.5%;
  aspect-ratio: 360 / 156;
  background: url("../assets/breeze/blink.webp") 0 0 / 600% 100% no-repeat;
  animation: breeze-blink 16s steps(5) infinite;
}

@keyframes breeze-breathe {
  0%, 100% { transform: rotate(-.16deg) scaleY(.997); }
  21% { transform: rotate(.24deg) scaleY(1.007); }
  50% { transform: rotate(.07deg) scaleY(.996); }
  71% { transform: rotate(-.28deg) scaleY(1.006); }
}

@keyframes breeze-plume {
  0%, 100% { transform: rotate(-1.6deg); }
  33% { transform: rotate(3.6deg); }
  62% { transform: rotate(-1deg); }
  78% { transform: rotate(1.5deg); }
}

/* 横排六帧，首帧透明，直接露出原画。第二次眨眼后紧跟一次短眨。 */
@keyframes breeze-blink {
  0%, 10%, 11.8%, 38%, 39.8%, 40.7%, 42.2%, 74%, 75.8%, 100% {
    background-position-x: 0%;
  }
  10.6%, 10.9%, 38.6%, 38.9%, 41.2%, 41.4%, 74.6%, 74.9% {
    background-position-x: 100%;
  }
}
.breeze-bank, .breeze-edge {
  background-image: url("../assets/breeze/bank.webp");
  transform-origin: 45% 94%;
  animation: breeze-stem 6.1s ease-in-out -1.9s infinite;
}
.breeze-edge {
  left: 0;
  bottom: -6%;
  width: max(36%, 51vh);
  aspect-ratio: 665/450;
  scale: -1 1;
  animation-direction: reverse;
  animation-delay: -4s;
  mask-image: linear-gradient(to right, transparent, black 24%);
}
.breeze-spray {
  background-image: url("../assets/breeze/spray.webp");
  transform-origin: 59% 90%;
  animation: breeze-stem 6.1s ease-in-out -1.36s infinite;
}
.breeze-near {
  background-image: url("../assets/breeze/near.webp");
  transform-origin: 43% 99%;
  animation: breeze-near 8.2s ease-in-out -5s infinite;
}
@keyframes breeze-wave {
  0%, 100% { transform: rotate(1.8deg) skewX(-.5deg); }
  33% { transform: rotate(-3.5deg) skewX(2.8deg) scaleX(1.024); }
  62% { transform: rotate(.6deg) skewX(-.9deg); }
  78% { transform: rotate(-.95deg) skewX(1.25deg) scaleX(1.01); }
}
@keyframes breeze-fly {
  0%, 100% { transform: rotate(3.2deg) skewX(-1deg); }
  34% { transform: rotate(-5.3deg) skewX(4deg) scaleX(1.035); }
  59% { transform: rotate(1.25deg) skewX(-1.7deg); }
  76% { transform: rotate(-2.6deg) skewX(1.85deg) scaleX(1.02); }
}
@keyframes breeze-curl {
  0%, 100% { transform: rotate(2deg) skewX(1deg); }
  41% { transform: rotate(-4deg) skewX(3deg); }
  74% { transform: rotate(.5deg) skewX(-1deg); }
}
@keyframes breeze-stem {
  0%, 100% { transform: skewX(1.4deg) rotate(-.6deg); }
  35% { transform: skewX(-3.1deg) rotate(.8deg) scaleY(.989); }
  60% { transform: skewX(.5deg) rotate(-.4deg); }
  75% { transform: skewX(-1.45deg) rotate(.4deg); }
}
@keyframes breeze-near {
  0%, 100% { transform: translateX(-1%) rotate(-2deg); }
  48% { transform: translateX(4%) rotate(3deg); }
  80% { transform: translateX(1%) rotate(.45deg); }
}
.breeze-petal {
  position: absolute;
  left: -7%;
  width: var(--size);
  height: var(--size);
  animation: breeze-drift var(--travel) linear var(--delay) infinite;
}
.breeze-petal i, .breeze-petal i::before {
  display: block;
  width: 100%;
  height: 100%;
  animation: breeze-float var(--flutter) ease-in-out var(--delay) infinite alternate;
}
.breeze-petal i::before {
  content: "";
  height: 62%;
  border-radius: 85% 30% 74% 16% / 72% 28% 75% 26%;
  background: linear-gradient(155deg, white 15%, var(--tint) 62%, #fffdfa 90%);
  box-shadow: inset 0 1px 1px #ffffffdb, 0 1px 2px #62519140, 0 0 6px #fff2cb66;
  animation: breeze-spin var(--spin) linear var(--delay) infinite;
}
.breeze-close i::before { filter: blur(1.25px); }
@keyframes breeze-drift {
  from { transform: translate(0, 0); }
  to { transform: translate(114vw, var(--fall)); }
}
@keyframes breeze-float {
  from { transform: translateY(calc(-1 * var(--lift))); }
  to { transform: translateY(var(--lift)); }
}
@keyframes breeze-spin {
  0% { transform: rotate(-35deg) scaleY(.92) skewX(-8deg); }
  19% { transform: rotate(38deg) scaleY(.31) skewX(20deg); }
  43% { transform: rotate(112deg) scaleY(1) skewX(-5deg); }
  72% { transform: rotate(233deg) scaleY(.38) skewX(24deg); }
  100% { transform: rotate(325deg) scaleY(.92) skewX(-8deg); }
}
.breeze-glint {
  position: absolute;
  border-radius: 50%;
  background: #fffdf0;
  box-shadow: 0 0 6px 2px #ffe8ab9c;
  animation: breeze-glow var(--travel) ease-in-out var(--delay) infinite;
}
@keyframes breeze-glow {
  0% { opacity: 0; transform: translate(0, 0) scale(.6); }
  45% { opacity: .86; }
  85% { opacity: .17; }
  100% { opacity: 0; transform: translate(6vw, -8vh) scale(1); }
}
.breeze[data-paused] *, .breeze[data-paused] *::before, .breeze[data-paused] *::after {
  animation-play-state: paused;
}
@media (prefers-reduced-motion: reduce) {
  .breeze *, .breeze *::before, .breeze *::after { animation: none; }
  .breeze-glint, .breeze-petal, .breeze-char::after { display: none; }
}
@media (min-width: 768px) {
  :root[data-side="left"] .breeze { transform: scaleX(-1); }
}
@media (max-aspect-ratio: 5/4) {
  .breeze { background-position: 16% center; }
  .breeze-art { height: min(86%, 88vw); }
}
@media (max-aspect-ratio: 3/4) {
  .breeze { background-position: 20% center; }
}
@media (max-width: 767px) {
  .breeze { background-size: auto 100%; background-position: 28% center; }
  .breeze-art {
    top: env(safe-area-inset-top, 0px);
    bottom: auto;
    height: calc(var(--banner-height) * 1.37);
    left: 55%;
    mask-image: linear-gradient(black 71%, transparent 99%);
  }
  .breeze-edge { width: 78%; }
  .breeze-bank { top: 48%; }
  .breeze-spray { top: 53%; }
  .breeze-near { top: 61%; }
  .breeze-petal { width: calc(var(--size) * .74); height: calc(var(--size) * .74); }
  .breeze-glint:nth-child(even), .breeze-petal:nth-child(3n) { display: none; }
}
</style>
