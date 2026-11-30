<script lang="ts">
  // Release history bundled with the app (RELEASE_NOTES.md), so it works offline.
  import { ScrollText, X } from 'lucide-svelte';
  import { popup, reveal, backdropFade } from '$lib/motion';
  import { parseReleaseNotes, codeSpans } from '$lib/releaseNotes';
  import notes from '../../RELEASE_NOTES.md?raw';
  let { current = '', onClose }: { current?: string; onClose: () => void } = $props();
  const releases = parseReleaseNotes(notes);
  let chosen = $state(releases.find(r => r.version === current) ?? releases[0]);
  let article = $state<HTMLElement>();
  function choose(release: typeof chosen) { chosen = release; article?.scrollTo({ top: 0 }); }
</script>

<div class="scrim" aria-hidden="true" transition:backdropFade></div>
<div class="changelog" role="dialog" aria-label="更新日志" tabindex="-1" use:popup={onClose} transition:reveal>
  <header>
    <span class="badge"><ScrollText size={16} /></span>
    <div><strong>更新日志</strong><small>{current ? `当前版本 ${current}` : `共 ${releases.length} 个版本`}</small></div>
    <button class="icon" aria-label="关闭更新日志" onclick={onClose}><X size={15} /></button>
  </header>
  <div class="body">
    <ul aria-label="版本">
      {#each releases as release (release.version)}
        <li><button class:chosen={chosen?.version === release.version} aria-pressed={chosen?.version === release.version} onclick={() => choose(release)}>
          <b>{release.version}{#if release.version === current}<em>当前</em>{:else if release === releases[0]}<em>最新</em>{/if}</b>
          {#if release.summary}<small>{release.summary}</small>{/if}
        </button></li>
      {/each}
    </ul>
    <article bind:this={article} aria-label="{chosen?.version} 更新内容">
      {#if chosen}
        <h2>{chosen.version}<small>{chosen.name}</small></h2>
        {#each chosen.blocks as block, i (i)}
          {#if block.kind === 'heading'}<h3>{block.text}</h3>
          {:else}
            <p class:item={block.kind === 'item'}>{#each codeSpans(block.text) as part, j (j)}{#if part.code}<code>{part.text}</code>{:else}{part.text}{/if}{/each}</p>
          {/if}
        {/each}
      {/if}
    </article>
  </div>
</div>

<style>
  .scrim { position: fixed; inset: 0; z-index: 150; background: var(--overlay); }
  .changelog { position: fixed; z-index: 160; left: 50%; top: 50%; translate: -50% -50%; width: min(720px, calc(100vw - 40px)); height: min(540px, calc(100vh - 60px)); display: flex; flex-direction: column;
    background: var(--material); -webkit-backdrop-filter: var(--material-blur); backdrop-filter: var(--material-blur); color: var(--text); border: 0; border-radius: var(--radius-lg); box-shadow: var(--material-shadow); font: 13px/1.5 var(--font); overflow: hidden; }
  header { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--hairline); }
  .badge { display: grid; place-items: center; width: 32px; height: 32px; border-radius: var(--radius); background: var(--accent-soft); color: var(--accent); }
  header div { display: flex; flex-direction: column; min-width: 0; }
  header strong { font-size: 14px; font-weight: 600; }
  header small { color: var(--muted); font-size: 11px; }
  button { border: 0; border-radius: var(--radius-sm); background: transparent; font: inherit; color: var(--text); cursor: pointer; transition: background var(--motion-fast), transform var(--motion-fast); }
  button:hover { background: var(--hover); }
  button:active { transform: scale(.97); }
  button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .icon { margin-left: auto; width: 28px; height: 28px; padding: 0; border-radius: 50%; color: var(--muted); display: grid; place-items: center; }
  .icon:hover { background: var(--hover-strong); color: var(--text); }
  .body { flex: 1; min-height: 0; display: grid; grid-template-columns: 220px minmax(0, 1fr); }
  ul { margin: 0; padding: 6px; list-style: none; overflow: auto; border-right: 1px solid var(--hairline); background: color-mix(in srgb, var(--surface-muted) 65%, transparent); }
  li button { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; width: 100%; padding: 8px 10px; text-align: left; }
  li button.chosen { background: var(--accent-soft); }
  li b { display: flex; align-items: center; gap: 6px; font: 500 12.5px/1.5 var(--mono, ui-monospace, monospace); }
  li em { font: 500 10px/1.6 var(--font); font-style: normal; padding: 0 5px; border-radius: var(--radius-sm); background: var(--accent-soft); color: var(--accent); }
  li button.chosen em { background: var(--accent); color: var(--on-accent); }
  li small { color: var(--muted); font-size: 11.5px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  article { overflow: auto; padding: 16px 20px 22px; user-select: text; }
  h2 { display: flex; align-items: baseline; gap: 10px; margin: 0 0 6px; font: 600 20px/1.3 var(--mono, ui-monospace, monospace); }
  h2 small { font: 12px/1.4 var(--font); color: var(--muted); }
  h3 { margin: 16px 0 4px; font-size: 13px; font-weight: 600; }
  p { margin: 6px 0 0; color: var(--text); line-height: 1.65; }
  p.item { position: relative; padding-left: 14px; color: var(--text); }
  p.item::before { content: ''; position: absolute; left: 2px; top: .7em; width: 5px; height: 5px; border-radius: 1px; background: var(--accent); }
  code { font: 12px/1.4 var(--mono, ui-monospace, monospace); padding: 0 4px; border-radius: 4px; background: var(--fill, var(--hover)); overflow-wrap: anywhere; }
  @media (max-width: 560px) { .body { grid-template-columns: 1fr; } ul { max-height: 160px; border-right: 0; border-bottom: 1px solid var(--hairline); } }
</style>
