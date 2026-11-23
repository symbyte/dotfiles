return {
  "neovim/nvim-lspconfig",
  opts = {
    inlay_hints = { enabled = false },
    servers = {
      copilot = { enabled = false },
      marksman = { enabled = false },
      vtsls = {
        settings = {
          typescript = {
            -- codenta-web's apps/web project needs >3 GB to load; the 3072 MB
            -- default makes tsserver OOM-abort and vtsls restart it forever.
            tsserver = { maxTsServerMemory = 8192 },
          },
        },
      },
    },
  },
}
