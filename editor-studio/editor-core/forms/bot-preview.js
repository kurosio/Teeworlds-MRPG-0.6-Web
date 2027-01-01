(() => {
  class BotPreview extends HTMLElement {
    async connectedCallback() {
      const id = Number(this.dataset.id);
      const { DB, utils } = window.EditorCore;
      const name = document.createElement('strong');
      const detail = document.createElement('small');
      const caption = document.createElement('div');
      caption.append(name, detail);
      this.setAttribute('role', 'status');
      this.replaceChildren(caption);
      name.textContent = id ? 'Loading…' : 'Choose a companion';
      detail.textContent = id ? '#' + id : 'Search by name or ID below.';
      if (!id) return;
      try {
        const { item: row } = await DB.getOne('bots', id);
        if (!this.isConnected) return;
        if (!row) throw new Error();
        name.textContent = row.label;
        const skin = utils.parseSkinInfo(row.JsonTeeInfo) || { name: 'default' };
        detail.textContent = '#' + id + ' · ' + skin.name;
        const api = await utils.getSkinsApi();
        if (!this.isConnected) return;
        if (!api) {
          detail.append(' · Skin preview is not configured');
          return;
        }
        const img = document.createElement('img');
        img.alt = 'Skin of ' + row.label;
        img.width = img.height = 76;
        img.onerror = () => {
          img.remove();
          detail.append(' · Skin unavailable');
        };
        img.src = utils.renderSkinApiUrl(api, skin);
        this.prepend(img);
      } catch {
        name.textContent = 'Could not load this bot';
        detail.textContent = '#' + id + ' · Check the selected ID and access to the bot list.';
      }
    }
  }

  class CharacterCount extends HTMLElement {
    connectedCallback() {
      const field = this.previousElementSibling;
      const limit = Number(this.dataset.limit);
      const update = () => {
        const length = Array.from(field.value).length;
        this.textContent = length + ' / ' + limit;
        this.classList.toggle('is-over', length > limit);
      };
      field.addEventListener('input', update);
      update();
    }
  }

  customElements.define('mrpg-bot-preview', BotPreview);
  customElements.define('mrpg-character-count', CharacterCount);
})();
