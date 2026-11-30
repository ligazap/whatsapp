/**
 * emojis.js — seletor de emojis leve (sem biblioteca externa), com categorias.
 * O emoji escolhido é inserido na posição do cursor no campo de mensagem.
 */
const CATEGORIAS = [
  ['😀', 'Rostos', '😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😗 😚 😙 😋 😛 😜 🤪 😝 🤑 🤗 🤭 🤫 🤔 🤐 🤨 😐 😑 😶 😏 😒 🙄 😬 😌 😔 😪 🤤 😴 😷 🤒 🤕 🤢 🤮 🥵 🥶 🥴 😵 🤯 🤠 🥳 😎 🤓 🧐 😕 😟 🙁 😮 😯 😲 😳 🥺 😦 😧 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠'],
  ['👍', 'Gestos', '👍 👎 👌 🤌 🤏 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 🖖 👋 👏 🙌 👐 🤲 🤝 🙏 ✍️ 💪 🫶 👀 🧠 🫡'],
  ['❤️', 'Corações', '❤️ 🧡 💛 💚 💙 💜 🖤 🤍 🤎 💔 ❣️ 💕 💞 💓 💗 💖 💘 💝 💟 ✨ 🌟 ⭐ 🔥 💯'],
  ['🐶', 'Natureza', '🐶 🐱 🐭 🐹 🐰 🦊 🐻 🐼 🐨 🐯 🦁 🐮 🐷 🐸 🐵 🐔 🐧 🐦 🦋 🐝 🌸 🌹 🌻 🌼 🌷 🌱 🌳 🍀 ☀️ 🌤️ ⛅ 🌧️ ⛈️ 🌈 ❄️ 🌊'],
  ['🍉', 'Comida', '🍎 🍐 🍊 🍋 🍌 🍉 🍇 🍓 🍒 🍍 🥭 🥥 🥑 🍅 🥕 🌽 🥦 🍞 🧀 🍳 🍔 🍟 🍕 🌭 🥪 🌮 🍝 🍣 🍰 🎂 🍫 🍿 ☕ 🍵 🥤 🍺'],
  ['🏥', 'Lugares', '🏥 🏠 🏢 🏫 🏦 🏪 ⛪ 🚗 🚕 🚌 🚑 🚒 🚓 ✈️ 🚀 🗺️ 📍 🧭'],
  ['🎁', 'Objetos', '📱 💻 ⌨️ 🖨️ 📞 ☎️ 📠 📺 📷 🎥 💡 🔦 📄 📃 📑 📊 📈 📉 📅 📆 🗓️ 📋 📌 📎 ✂️ 🔒 🔓 🔑 💊 💉 🩺 🩹 🧪 🎁 🎉 🎊 🏆 🎯'],
  ['✅', 'Símbolos', '✅ ☑️ ✔️ ❌ ❎ ⚠️ 🚫 ⛔ ❓ ❗ ‼️ ⁉️ 🔴 🟠 🟡 🟢 🔵 🟣 ⚫ ⚪ ➡️ ⬅️ ⬆️ ⬇️ 🔄 🔁 🔔 🔕 ⏰ ⏱️ ⌛ 🆗 🆕 🆓 1️⃣ 2️⃣ 3️⃣ 4️⃣ 5️⃣ 6️⃣ 7️⃣ 8️⃣ 9️⃣ 🔟'],
];

const $ = (id) => document.getElementById(id);

export function inicializarEmojis({ aoEscolher }) {
  const seletor = $('seletor-emoji');
  const cats = $('emoji-categorias');
  const grade = $('emoji-grade');

  cats.innerHTML = CATEGORIAS.map(([icone, nome], i) =>
    `<button type="button" data-categoria="${i}" title="${nome}" class="${i === 0 ? 'ativa' : ''}">${icone}</button>`).join('');
  const mostrarCategoria = (i) => {
    cats.querySelectorAll('button').forEach((b) => b.classList.toggle('ativa', Number(b.dataset.categoria) === i));
    grade.innerHTML = CATEGORIAS[i][2].split(' ').map((e) => `<button type="button" data-emoji="${e}">${e}</button>`).join('');
  };
  mostrarCategoria(0);

  $('btn-emoji').addEventListener('click', (ev) => {
    ev.stopPropagation();
    seletor.classList.toggle('hidden');
  });
  cats.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-categoria]');
    if (b) mostrarCategoria(Number(b.dataset.categoria));
  });
  grade.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-emoji]');
    if (b) aoEscolher(b.dataset.emoji);
  });
  document.addEventListener('click', (ev) => {
    if (!seletor.classList.contains('hidden') && !seletor.contains(ev.target) && ev.target.id !== 'btn-emoji') {
      seletor.classList.add('hidden');
    }
  });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') seletor.classList.add('hidden'); });
}
