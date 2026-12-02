return {
  "folke/persistence.nvim",
  config = function(_, opts)
    local persistence = require("persistence")
    persistence.setup(opts)
    -- Neovim started on files is a one-off editor (OMP prompts, Zellij scrollback, git
    -- messages) running in a worktree; saving would replace that worktree's session with
    -- the throwaway /tmp buffer, which the dev layout then restores.
    if vim.fn.argc(-1) > 0 then
      persistence.stop()
    end
  end,
}
