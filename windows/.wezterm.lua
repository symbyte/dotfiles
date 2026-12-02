local wezterm = require 'wezterm'
local act = wezterm.action

local active_tab = { bg_color = '#3a3d41', fg_color = '#ffffff' }
local bell_bg, bell_fg = '#e5b567', '#1e1e1e'
local bell_icon = wezterm.nerdfonts.md_bell

local bell_times = {}

-- NVIDIA's OpenGL driver crashes in d3d11 on its present thread when Vibepollo swaps
-- the display topology for a stream. Render through DirectX 12 on the RTX instead;
-- Vulkan on NVIDIA presents through the same layered DXGI path as OpenGL, so pin Dx12.
-- wezterm.gui is nil in wezterm.exe CLI processes, which evaluate this file too.
local function discrete_dx12_gpu()
  if not wezterm.gui then
    return nil
  end
  for _, gpu in ipairs(wezterm.gui.enumerate_gpus()) do
    if gpu.backend == 'Dx12' and gpu.device_type == 'DiscreteGpu' then
      return gpu
    end
  end
end

local wsl_distro = 'Ubuntu'
-- WezTerm runs on Windows, so read the distro's /proc through its 9P share.
local meminfo_path = '\\\\wsl.localhost\\' .. wsl_distro .. '\\proc\\meminfo'
local memory_refresh_seconds = 5
-- Below this share of total RAM available, the RAM meter turns amber.
local low_memory_fraction = 0.10
local status_fg = '#858485'
local bar_track = '#3a3d41'
local bar_cells = 10
local partial_blocks = { '▏', '▎', '▍', '▌', '▋', '▊', '▉' }
local memory_status = { read_at = 0, cells = '' }

local function gib(kb)
  return string.format('%.1f', kb / 1048576)
end

-- Eighth-cell blocks give the short bar 80 steps of resolution.
local function bar(fraction)
  local eighths = math.max(0, math.min(bar_cells * 8, math.floor(fraction * bar_cells * 8 + 0.5)))
  local full, rest = eighths // 8, eighths % 8
  local partial = rest > 0 and partial_blocks[rest] or ''
  return string.rep('█', full) .. partial .. string.rep(' ', bar_cells - full - (rest > 0 and 1 or 0))
end

local function meter(label, used_kb, total_kb, color)
  local fraction = total_kb > 0 and used_kb / total_kb or 0
  return {
    { Foreground = { Color = color } },
    { Text = ' ' .. label .. ' ' },
    { Background = { Color = bar_track } },
    { Text = bar(fraction) },
    'ResetAttributes',
    { Foreground = { Color = color } },
    { Text = string.format(' %s/%sG ', gib(used_kb), gib(total_kb)) },
  }
end

local function wsl_memory_cells()
  local file = io.open(meminfo_path, 'r')
  if not file then
    return ''
  end
  local meminfo = file:read('a')
  file:close()

  local kb = {}
  for key, value in meminfo:gmatch('(%w+):%s+(%d+) kB') do
    kb[key] = tonumber(value)
  end
  if not (kb.MemAvailable and kb.MemTotal and kb.SwapFree and kb.SwapTotal) then
    return ''
  end

  local ram_color = kb.MemAvailable < kb.MemTotal * low_memory_fraction and bell_bg or status_fg
  local cells = meter('RAM', kb.MemTotal - kb.MemAvailable, kb.MemTotal, ram_color)
  local swap = meter('Swap', kb.SwapTotal - kb.SwapFree, kb.SwapTotal, status_fg)
  table.move(swap, 1, #swap, #cells + 1, cells)
  return wezterm.format(cells)
end

wezterm.on('bell', function(window, pane)
  bell_times[pane:pane_id()] = os.time()
end)

wezterm.on('update-status', function(window, pane)
  local id = pane:pane_id()
  -- Keep foreground bells visible briefly; background bells wait for focus.
  if window:is_focused() and bell_times[id] and os.time() - bell_times[id] >= 3 then
    bell_times[id] = nil
  end

  -- update-status fires every second per window; /proc reads cross the 9P share.
  local now = os.time()
  if now - memory_status.read_at >= memory_refresh_seconds then
    memory_status = { read_at = now, cells = wsl_memory_cells() }
  end
  window:set_right_status(memory_status.cells)
end)

wezterm.on('format-tab-title', function(tab)
  for _, pane in ipairs(tab.panes) do
    if bell_times[pane.pane_id] then
      local title = (tab.tab_index + 1) .. ': ' .. (tab.tab_title ~= '' and tab.tab_title or tab.active_pane.title)
      local cells = {
        { Background = { Color = bell_bg } },
        { Foreground = { Color = bell_fg } },
        { Attribute = { Intensity = 'Bold' } },
        { Text = ' ' .. bell_icon .. ' ' },
      }
      -- A ringing active tab keeps the amber bell cap but shows its title in active-tab colors.
      if tab.is_active then
        table.insert(cells, { Background = { Color = active_tab.bg_color } })
        table.insert(cells, { Foreground = { Color = active_tab.fg_color } })
        title = ' ' .. title
      end
      table.insert(cells, { Text = title .. ' ' })
      return cells
    end
  end
end)

return {
  default_domain = 'WSL:' .. wsl_distro,
  window_decorations = 'RESIZE',
  -- This WezTerm build cannot resolve the variable font's regular face.
  font = wezterm.font 'Monaspace Neon',
  font_size = 11,
  -- Keep the tiled window fixed; font shortcuts change cell size instead.
  adjust_window_size_when_changing_font_size = false,

  front_end = 'WebGpu',
  webgpu_preferred_adapter = discrete_dx12_gpu(),
  webgpu_power_preference = 'HighPerformance',

  use_fancy_tab_bar = false,
  tab_bar_at_bottom = true,
  hide_tab_bar_if_only_one_tab = false,

  -- Briefly highlight the ringing pane as well as its tab.
  visual_bell = {
    fade_in_duration_ms = 100,
    fade_out_duration_ms = 500,
    fade_in_function = 'EaseIn',
    fade_out_function = 'EaseOut',
    target = 'BackgroundColor',
  },

  keys = {
    { key = 'h', mods = 'CTRL|SHIFT', action = act.ActivatePaneDirection('Left') },
    { key = 'j', mods = 'CTRL|SHIFT', action = act.ActivatePaneDirection('Down') },
    { key = 'k', mods = 'CTRL|SHIFT', action = act.ActivatePaneDirection('Up') },
    { key = 'l', mods = 'CTRL|SHIFT', action = act.ActivatePaneDirection('Right') },
    { key = 'Enter', mods = 'CTRL|SHIFT', action = act.TogglePaneZoomState },
    { key = 'Enter', mods = 'SHIFT', action = act.SendString('\x1b\r') },
    -- Consume Windows' system-menu shortcut and forward Alt+Space to Zellij.
    { key = 'Space', mods = 'ALT', action = act.SendString('\x1b ') },
    -- Alt+[ and Alt+] go out as ESC [ and ESC ], the opening bytes of escape sequences,
    -- which Herdr cannot tell apart once ConPTY splits them. Send Shift+F11/F12 instead;
    -- Herdr and Zellij bind those to previous/next tab.
    { key = '[', mods = 'ALT', action = act.SendKey { key = 'F11', mods = 'SHIFT' } },
    { key = ']', mods = 'ALT', action = act.SendKey { key = 'F12', mods = 'SHIFT' } },

    -- Physical Win shortcuts; AHK bridges these to neutral keys only in WezTerm.
    -- Ubuntu's Linux home; wezterm.home_dir points at the Windows profile.
    { key = 'd', mods = 'SUPER', action = act.SplitHorizontal { domain = 'CurrentPaneDomain' } },
    { key = 'd', mods = 'SUPER|SHIFT', action = act.SplitVertical { domain = 'CurrentPaneDomain' } },
    { key = 'w', mods = 'SUPER', action = act.CloseCurrentPane { confirm = false } },
    { key = 't', mods = 'SUPER', action = act.SpawnCommandInNewTab { cwd = '/home/symbyte' } },
    { key = '[', mods = 'SUPER|SHIFT', action = act.ActivateTabRelative(-1) },
    { key = ']', mods = 'SUPER|SHIFT', action = act.ActivateTabRelative(1) },

    -- Command-style font sizing, including the unshifted equals key.
    { key = '=', mods = 'SUPER', action = act.IncreaseFontSize },
    { key = '+', mods = 'SUPER|SHIFT', action = act.IncreaseFontSize },
    { key = '-', mods = 'SUPER', action = act.DecreaseFontSize },

    -- Neutral Ctrl+Shift+F13..F20 chords received from komorebi.ahk.
    { key = 'F13', mods = 'CTRL|SHIFT', action = act.SplitHorizontal { domain = 'CurrentPaneDomain' } },
    { key = 'F14', mods = 'CTRL|SHIFT', action = act.SplitVertical { domain = 'CurrentPaneDomain' } },
    { key = 'F15', mods = 'CTRL|SHIFT', action = act.CloseCurrentPane { confirm = false } },
    { key = 'F16', mods = 'CTRL|SHIFT', action = act.SpawnCommandInNewTab { cwd = '/home/symbyte' } },
    { key = 'F17', mods = 'CTRL|SHIFT', action = act.ActivateTabRelative(-1) },
    { key = 'F18', mods = 'CTRL|SHIFT', action = act.ActivateTabRelative(1) },
    { key = 'F19', mods = 'CTRL|SHIFT', action = act.IncreaseFontSize },
    { key = 'F20', mods = 'CTRL|SHIFT', action = act.DecreaseFontSize },

    { key = 'v', mods = 'CTRL', action = act.PasteFrom('Clipboard') },
    { key = 'Space', mods = 'CTRL|SHIFT', action = act.QuickSelect },
  },

  mouse_bindings = {
    {
      event = { Down = { streak = 1, button = 'Right' } },
      mods = 'NONE',
      action = act.PasteFrom('Clipboard'),
    },
  },

  -- Exact palette from kitty's VSCode_Dark theme.
  colors = {
    foreground = '#cccccc',
    background = '#1e1e1e',
    selection_fg = '#cccccc',
    selection_bg = '#264f78',
    cursor_bg = '#ffffff',
    cursor_fg = '#1e1e1e',
    cursor_border = '#ffffff',
    split = '#414140',
    visual_bell = '#66512c',
    ansi = {
      '#000000', '#f14c4c', '#23d18b', '#f5f543',
      '#3b8eea', '#d670d6', '#29b8db', '#e5e5e5',
    },
    brights = {
      '#666666', '#cd3131', '#0dbc79', '#e5e510',
      '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5',
    },
    tab_bar = {
      background = '#1e1e1e',
      active_tab = active_tab,
      inactive_tab = { bg_color = '#1e1e1e', fg_color = '#858485' },
      inactive_tab_hover = { bg_color = '#3a3d41', fg_color = '#cccccc' },
      new_tab = { bg_color = '#1e1e1e', fg_color = '#858485' },
      new_tab_hover = { bg_color = '#3a3d41', fg_color = '#ffffff' },
    },
  },
}
