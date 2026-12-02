local M = {}

local function octo_buffers()
  return vim.tbl_filter(function(buf)
    return vim.api.nvim_buf_get_name(buf):match("^octo://") ~= nil
  end, vim.api.nvim_list_bufs())
end

-- Opens the current branch's pull request in Octo in a new last tab, keeping focus
-- where it is. Branches without a pull request open nothing and report nothing.
function M.open()
  -- Octo clears 'modified' after rendering only once the buffer is current, so quitting
  -- before visiting the pull request would offer to push it back to GitHub. Octo's own
  -- dirty check settles it and keeps the flag for real unsaved edits.
  vim.api.nvim_create_autocmd("QuitPre", {
    callback = function()
      for _, buf in ipairs(octo_buffers()) do
        vim.api.nvim_buf_call(buf, require("octo").render_signs)
      end
    end,
  })
  -- The pull request is reopened on every start, so a saved Octo tab would duplicate it.
  vim.api.nvim_create_autocmd("User", {
    pattern = "PersistenceSavePre",
    callback = function()
      for _, buf in ipairs(octo_buffers()) do
        vim.api.nvim_buf_delete(buf, { force = true })
      end
    end,
  })

  vim.system({ "gh", "pr", "view", "--json", "url", "--jq", ".url" }, { text = true }, function(result)
    local repo, number = vim.trim(result.stdout or ""):match("^https://[^/]+/([^/]+/[^/]+)/pull/(%d+)$")
    if result.code ~= 0 or not number then
      return
    end
    vim.schedule(function()
      local tab = vim.api.nvim_get_current_tabpage()
      -- No swap file: a killed Neovim would leave one behind and the next start would
      -- fail to render the pull request with E325.
      vim.cmd("noswapfile $tabedit " .. vim.fn.fnameescape(("octo://%s/pull/%s"):format(repo, number)))
      vim.api.nvim_set_current_tabpage(tab)
    end)
  end)
end

return M
