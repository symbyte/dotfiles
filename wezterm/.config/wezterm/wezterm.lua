local wezterm = require("wezterm")
local act = wezterm.action

local config = wezterm.config_builder()

-- Platform detection
local is_windows = wezterm.target_triple:find("windows") ~= nil

-- Set WSL as default on Windows
if is_windows then
  config.default_domain = "WSL:Ubuntu-24.04"
end

-- Theme (matching Ghostty's TokyoNight)
config.color_scheme = "Tokyo Night"

-- Font (NF variant on Windows, regular elsewhere)
if is_windows then
  config.font = wezterm.font("Monaspace Neon NF")
else
  config.font = wezterm.font("Monaspace Neon")
end
config.font_size = 8.0

local active_tab = wezterm.color.get_builtin_schemes()[config.color_scheme].tab_bar.active_tab
local bell_bg, bell_fg = "#e5b567", "#1e1e1e"
local bell_icon = wezterm.nerdfonts.md_bell
local bell_times = {}

wezterm.on("bell", function(window, pane)
  bell_times[pane:pane_id()] = os.time()
end)

wezterm.on("update-status", function(window, pane)
  local id = pane:pane_id()
  -- Keep foreground bells visible briefly; background bells wait for focus.
  if window:is_focused() and bell_times[id] and os.time() - bell_times[id] >= 3 then
    bell_times[id] = nil
  end
end)

-- Tab title shows current directory name of first pane
wezterm.on("format-tab-title", function(tab)
  for _, pane in ipairs(tab.panes) do
    if bell_times[pane.pane_id] then
      local title = (tab.tab_index + 1) .. ": " .. (tab.tab_title ~= "" and tab.tab_title or tab.active_pane.title)
      local cells = {
        { Background = { Color = bell_bg } },
        { Foreground = { Color = bell_fg } },
        { Attribute = { Intensity = "Bold" } },
        { Text = " " .. bell_icon .. " " },
      }
      -- A ringing active tab keeps the amber bell cap but shows its title in active-tab colors.
      if tab.is_active then
        table.insert(cells, { Background = { Color = active_tab.bg_color } })
        table.insert(cells, { Foreground = { Color = active_tab.fg_color } })
        title = " " .. title
      end
      table.insert(cells, { Text = title .. " " })
      return cells
    end
  end
  local pane = tab.active_pane
  local cwd = pane.current_working_dir
  if cwd then
    local path = cwd.file_path or cwd:gsub("^file://[^/]*", "")
    local dir = path:match("([^/]+)/?$") or path
    return " " .. dir .. " "
  end
  return tab.active_pane.title
end)

-- Adjust font size based on screen size (larger font for external displays)
-- Only on macOS; Windows uses the default font size (11.0)
if not is_windows then
  local function update_font_for_screen(window)
    local overrides = window:get_config_overrides() or {}
    local screens = wezterm.gui.screens()
    local active_screen = screens.active
    if active_screen.width > 2000 then
      overrides.font_size = 11.0
    else
      overrides.font_size = 8.0
    end
    window:set_config_overrides(overrides)
  end

  wezterm.on("window-config-reloaded", function(window, pane)
    update_font_for_screen(window)
  end)

  wezterm.on("window-resized", function(window, pane)
    update_font_for_screen(window)
  end)
end

-- Window appearance
config.window_decorations = "RESIZE" -- removes title bar but keeps resize handles
config.window_padding = {
  left = 2,
  right = 2,
  top = 2,
  bottom = 2,
}

-- Tab bar styling
config.use_fancy_tab_bar = false
config.tab_bar_at_bottom = false
config.hide_tab_bar_if_only_one_tab = false

-- macOS specific
config.macos_window_background_blur = 0
config.native_macos_fullscreen_mode = true
config.send_composed_key_when_left_alt_is_pressed = false
config.send_composed_key_when_right_alt_is_pressed = false

-- Scrollback (matching kitty's large scrollback)
config.scrollback_lines = 100000

-- No audio bell
config.audible_bell = "Disabled"

-- Briefly highlight the ringing pane as well as its tab.
config.visual_bell = {
  fade_in_duration_ms = 100,
  fade_out_duration_ms = 500,
  fade_in_function = "EaseIn",
  fade_out_function = "EaseOut",
  target = "BackgroundColor",
}
config.colors = { visual_bell = "#66512c" }

-- Window state persistence (matching Ghostty's window-save-state = always)
config.window_close_confirmation = "NeverPrompt"

-- Keybindings matching Ghostty config
-- Use SUPER (Win key) on Windows, CMD on macOS
local mod = is_windows and "SUPER" or "CMD"

config.keys = {
  -- Split navigation (ctrl+shift+h/j/k/l)
  { key = "h", mods = "CTRL|SHIFT", action = act.ActivatePaneDirection("Left") },
  { key = "j", mods = "CTRL|SHIFT", action = act.ActivatePaneDirection("Down") },
  { key = "k", mods = "CTRL|SHIFT", action = act.ActivatePaneDirection("Up") },
  { key = "l", mods = "CTRL|SHIFT", action = act.ActivatePaneDirection("Right") },

  -- Toggle split zoom (ctrl+shift+enter)
  { key = "Enter", mods = "CTRL|SHIFT", action = act.TogglePaneZoomState },

  -- Shift+enter sends escape sequence (matching Ghostty's keybind = shift+enter=text:\x1b\r)
  { key = "Enter", mods = "SHIFT", action = act.SendString("\x1b\r") },

  -- Split panes
  { key = "d", mods = mod, action = act.SplitHorizontal({ domain = "CurrentPaneDomain" }) },
  { key = "d", mods = mod .. "|SHIFT", action = act.SplitVertical({ domain = "CurrentPaneDomain" }) },

  -- Close pane
  { key = "w", mods = mod, action = act.CloseCurrentPane({ confirm = false }) },

  -- New tab in current directory
  { key = "t", mods = mod, action = act.SpawnCommandInNewTab({ cwd = wezterm.home_dir }) },

  -- Tab navigation
  { key = "[", mods = mod .. "|SHIFT", action = act.ActivateTabRelative(-1) },
  { key = "]", mods = mod .. "|SHIFT", action = act.ActivateTabRelative(1) },

  -- Quick select mode (like copy mode)
  { key = "Space", mods = "CTRL|SHIFT", action = act.QuickSelect },

  -- Ctrl+V paste (for Windows compatibility)
  { key = "v", mods = "CTRL", action = act.PasteFrom("Clipboard") },

  -- Disable Alt+Space system menu so it passes through to terminal
  { key = "Space", mods = "ALT", action = act.DisableDefaultAssignment },
}

-- On Windows, AHK remaps Alt+Space to Ctrl+Shift+F5 to bypass the system menu.
-- Translate it back to Alt+Space so Zellij receives the correct key.
if is_windows then
  table.insert(config.keys, { key = "F5", mods = "CTRL|SHIFT", action = act.SendKey({ key = " ", mods = "ALT" }) })
end

-- Mouse bindings
config.mouse_bindings = {
  -- Right click paste
  {
    event = { Down = { streak = 1, button = "Right" } },
    mods = "NONE",
    action = act.PasteFrom("Clipboard"),
  },
}

return config
