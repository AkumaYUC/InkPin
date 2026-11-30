<script lang="ts">
  import { MoreHorizontal, ChevronsLeft, ChevronsRight, Pin, Moon, Sun } from 'lucide-svelte';
  import { popup, reveal } from '$lib/motion';

  let { pinned, dark, onPin, onTheme, onDock }: {
    pinned: boolean; dark: boolean;
    onPin: () => void; onTheme: () => void; onDock: (side: 'left' | 'right') => void;
  } = $props();
  let open = $state(false);
  let trigger = $state<HTMLButtonElement>();
  function select(action: () => void) { open = false; action(); }
</script>

<div class="window-menu">
  <button bind:this={trigger} aria-label="窗口选项" title="窗口选项" aria-haspopup="menu" aria-expanded={open} onclick={() => open = !open}><MoreHorizontal size={16} /></button>
  {#if open}
    <div class="items" role="menu" aria-label="窗口选项" tabindex="-1" use:popup={{ close: () => open = false, trigger }} transition:reveal>
        <button role="menuitemcheckbox" aria-checked={pinned} onclick={() => select(onPin)}><Pin size={14} />{pinned ? '取消窗口置顶' : '窗口置顶'}</button>
        <button role="menuitemcheckbox" aria-checked={dark} onclick={() => select(onTheme)}>{#if dark}<Sun size={14} />切换到浅色{:else}<Moon size={14} />切换到深色{/if}</button>
      <button role="menuitem" onclick={() => select(() => onDock('left'))}><ChevronsLeft size={14} />收起到左侧边缘</button>
      <button role="menuitem" onclick={() => select(() => onDock('right'))}><ChevronsRight size={14} />收起到右侧边缘</button>
    </div>
  {/if}
</div>

<style>
  .window-menu { position: relative; }
  button { display: flex; align-items: center; border: 0; background: transparent; color: var(--muted); cursor: pointer; }
  button:hover, button[aria-expanded="true"] { color: var(--text); background: var(--hover-strong); }
  .window-menu > button { width: 28px; height: 28px; border-radius: 50%; justify-content: center; }
  .items { position: absolute; top: 34px; right: 0; z-index: 60; width: 164px; padding: 5px; border-radius: var(--radius-sm); background: var(--material); backdrop-filter: var(--material-blur); box-shadow: var(--material-shadow); }
  .items button { width: 100%; height: 29px; padding: 0 9px; gap: 9px; border-radius: var(--px-radius); font-size: 12px; color: var(--text); }
</style>
