<script>
  import { avatarColor, initials } from '../lib/format.js';
  let { name, email = '', size = 'w-7' } = $props();
</script>

<div class="avatar avatar-placeholder flex-none" title="{name} <{email}>">
  <div class="{size} rounded-full text-white" style:background={avatarColor(email || name)}>
    <span class="text-[11px] font-bold">{initials(name)}</span>
  </div>
</div>
