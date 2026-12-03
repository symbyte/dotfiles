-- octo.nvim has no pager option. Every PR diff entry point (`:Octo pr diff`, the
-- "View diff" action, the show_pr_diff mapping) looks up
-- `require("octo.commands").show_pr_diff` at call time, so replacing it routes
-- them all through delta, which reads its options from the [delta] git config.
local function show_pr_diff_in_delta()
  local buffer = require("octo.utils").get_current_buffer()
  if not buffer or not buffer:isPullRequest() then
    return
  end

  local diff_buf = vim.api.nvim_create_buf(false, true)
  vim.api.nvim_set_current_buf(diff_buf)
  local cmd = string.format(
    "gh pr diff %s --repo %s --color=never | delta",
    buffer.number,
    vim.fn.shellescape(buffer.repo)
  )
  vim.fn.jobstart({ "bash", "-o", "pipefail", "-c", cmd }, {
    term = true,
    on_exit = function(_, code)
      -- Keep the terminal open on failure so the gh/delta error stays readable.
      if code == 0 and vim.api.nvim_buf_is_valid(diff_buf) then
        vim.api.nvim_buf_delete(diff_buf, { force = true })
      end
    end,
  })
  vim.cmd.startinsert()
end

-- Octo switches review files with nvim_win_set_buf, so each diff window's jumplist keeps
-- the buffers of files reviewed earlier. Jumping back to one (<C-o> after gf) shows that
-- file while Octo's layout still points at the newer one: review commands then act on the
-- wrong file and the pair is no longer diffed. Selecting the shown file re-syncs them.
local function follow_review_file(args)
  local review = require("octo.reviews").get_current_review()
  local layout = review and review.layout
  local win = vim.api.nvim_get_current_win()
  if not layout or (win ~= layout.left_winid and win ~= layout.right_winid) then
    return
  end
  local current = layout:get_current_file()
  for _, file in ipairs(layout.files) do
    if file ~= current and (file.left_bufid == args.buf or file.right_bufid == args.buf) then
      -- Deferred so the jump that entered the buffer finishes before Octo swaps both windows.
      vim.schedule(function()
        if vim.api.nvim_win_is_valid(win) and vim.api.nvim_win_get_buf(win) == args.buf then
          layout:set_current_file(file)
        end
      end)
      return
    end
  end
end

return {
  { "nvim-tree/nvim-web-devicons" },
  {
    "pwntester/octo.nvim",
    -- commit = "916932d3af7f46359d77432d85ceea37fc006110",
    dependencies = {
      "nvim-lua/plenary.nvim",
      "nvim-telescope/telescope.nvim",
      "nvim-tree/nvim-web-devicons",
    },
    config = function()
      require("octo").setup({
        poll = {
          enabled = true,
        },
        suppress_missing_scope = {
          projects_v2 = true,
        },
        mappings = {
          issue = {
            close_issue = { lhs = "<space>ic", desc = "close issue" },
            reopen_issue = { lhs = "<space>io", desc = "reopen issue" },
            list_issues = { lhs = "<space>il", desc = "list open issues on same repo" },
            reload = { lhs = "<C-r>", desc = "reload issue" },
            open_in_browser = { lhs = "<C-b>", desc = "open issue in browser" },
            copy_url = { lhs = "<C-y>", desc = "copy url to system clipboard" },
            -- add_assignee = { lhs = "<space>aa", desc = "add assignee" }, conflicts with my ai toggle, and I never use this
            remove_assignee = { lhs = "<space>ad", desc = "remove assignee" },
            create_label = { lhs = "<space>lc", desc = "create label" },
            add_label = { lhs = "<space>la", desc = "add label" },
            remove_label = { lhs = "<space>ld", desc = "remove label" },
            goto_issue = { lhs = "<space>gi", desc = "navigate to a local repo issue" },
            add_comment = { lhs = "<space>ca", desc = "add comment" },
            delete_comment = { lhs = "<space>cd", desc = "delete comment" },
            next_comment = { lhs = "]c", desc = "go to next comment" },
            prev_comment = { lhs = "[c", desc = "go to previous comment" },
            react_hooray = { lhs = "<space>rp", desc = "add/remove 🎉 reaction" },
            react_heart = { lhs = "<space>rh", desc = "add/remove ❤️ reaction" },
            react_eyes = { lhs = "<space>re", desc = "add/remove 👀 reaction" },
            react_thumbs_up = { lhs = "<space>r+", desc = "add/remove 👍 reaction" },
            react_thumbs_down = { lhs = "<space>r-", desc = "add/remove 👎 reaction" },
            react_rocket = { lhs = "<space>rr", desc = "add/remove 🚀 reaction" },
            react_laugh = { lhs = "<space>rl", desc = "add/remove 😄 reaction" },
            react_confused = { lhs = "<space>rc", desc = "add/remove 😕 reaction" },
          },
          pull_request = {
            checkout_pr = { lhs = "<space>po", desc = "checkout PR" },
            merge_pr = { lhs = "<space>pm", desc = "merge commit PR" },
            squash_and_merge_pr = { lhs = "<space>psm", desc = "squash and merge PR" },
            rebase_and_merge_pr = { lhs = "<space>prm", desc = "rebase and merge PR" },
            list_commits = { lhs = "<space>pc", desc = "list PR commits" },
            list_changed_files = { lhs = "<space>pf", desc = "list PR changed files" },
            show_pr_diff = { lhs = "<space>pd", desc = "show PR diff" },
            add_reviewer = { lhs = "<space>va", desc = "add reviewer" },
            remove_reviewer = { lhs = "<space>vd", desc = "remove reviewer request" },
            close_issue = { lhs = "<space>ic", desc = "close PR" },
            reopen_issue = { lhs = "<space>io", desc = "reopen PR" },
            list_issues = { lhs = "<space>il", desc = "list open issues on same repo" },
            reload = { lhs = "<C-r>", desc = "reload PR" },
            open_in_browser = { lhs = "<C-b>", desc = "open PR in browser" },
            copy_url = { lhs = "<C-y>", desc = "copy url to system clipboard" },
            goto_file = { lhs = "gf", desc = "go to file" },
            -- add_assignee = { lhs = "<space>aa", desc = "add assignee" }, conflicts with my ai toggle, and I never use this
            remove_assignee = { lhs = "<space>ad", desc = "remove assignee" },
            create_label = { lhs = "<space>lc", desc = "create label" },
            add_label = { lhs = "<space>la", desc = "add label" },
            remove_label = { lhs = "<space>ld", desc = "remove label" },
            goto_issue = { lhs = "<space>gi", desc = "navigate to a local repo issue" },
            add_comment = { lhs = "<space>ca", desc = "add comment" },
            delete_comment = { lhs = "<space>cd", desc = "delete comment" },
            next_comment = { lhs = "]c", desc = "go to next comment" },
            prev_comment = { lhs = "[c", desc = "go to previous comment" },
            react_hooray = { lhs = "<space>rp", desc = "add/remove 🎉 reaction" },
            react_heart = { lhs = "<space>rh", desc = "add/remove ❤️ reaction" },
            react_eyes = { lhs = "<space>re", desc = "add/remove 👀 reaction" },
            react_thumbs_up = { lhs = "<space>r+", desc = "add/remove 👍 reaction" },
            react_thumbs_down = { lhs = "<space>r-", desc = "add/remove 👎 reaction" },
            react_rocket = { lhs = "<space>rr", desc = "add/remove 🚀 reaction" },
            react_laugh = { lhs = "<space>rl", desc = "add/remove 😄 reaction" },
            react_confused = { lhs = "<space>rc", desc = "add/remove 😕 reaction" },
            review_start = { lhs = "<space>vs", desc = "start a review for the current PR" },
            review_resume = { lhs = "<space>vr", desc = "resume a pending review for the current PR" },
          },
          review_thread = {
            goto_issue = { lhs = "<space>gi", desc = "navigate to a local repo issue" },
            add_comment = { lhs = "<space>ca", desc = "add comment" },
            add_suggestion = { lhs = "<space>sa", desc = "add suggestion" },
            delete_comment = { lhs = "<space>cd", desc = "delete comment" },
            next_comment = { lhs = "]c", desc = "go to next comment" },
            prev_comment = { lhs = "[c", desc = "go to previous comment" },
            select_next_entry = { lhs = "]q", desc = "move to previous changed file" },
            select_prev_entry = { lhs = "[q", desc = "move to next changed file" },
            select_first_entry = { lhs = "[Q", desc = "move to first changed file" },
            select_last_entry = { lhs = "]Q", desc = "move to last changed file" },
            close_review_tab = { lhs = "<C-c>", desc = "close review tab" },
            react_hooray = { lhs = "<space>rp", desc = "add/remove 🎉 reaction" },
            react_heart = { lhs = "<space>rh", desc = "add/remove ❤️ reaction" },
            react_eyes = { lhs = "<space>re", desc = "add/remove 👀 reaction" },
            react_thumbs_up = { lhs = "<space>r+", desc = "add/remove 👍 reaction" },
            react_thumbs_down = { lhs = "<space>r-", desc = "add/remove 👎 reaction" },
            react_rocket = { lhs = "<space>rr", desc = "add/remove 🚀 reaction" },
            react_laugh = { lhs = "<space>rl", desc = "add/remove 😄 reaction" },
            react_confused = { lhs = "<space>rc", desc = "add/remove 😕 reaction" },
          },
          submit_win = {
            approve_review = { lhs = "<C-a>", desc = "approve review" },
            comment_review = { lhs = "<C-m>", desc = "comment review" },
            request_changes = { lhs = "<C-r>", desc = "request changes review" },
            close_review_tab = { lhs = "<C-c>", desc = "close review tab" },
          },
          review_diff = {
            submit_review = { lhs = "<leader>vs", desc = "submit review" },
            discard_review = { lhs = "<leader>vd", desc = "discard review" },
            add_review_comment = { lhs = "<space>ca", desc = "add a new review comment" },
            add_review_suggestion = { lhs = "<space>sa", desc = "add a new review suggestion" },
            focus_files = { lhs = "<leader>e", desc = "move focus to changed file panel" },
            toggle_files = { lhs = "<leader>b", desc = "hide/show changed files panel" },
            next_thread = { lhs = "]t", desc = "move to next thread" },
            prev_thread = { lhs = "[t", desc = "move to previous thread" },
            select_next_entry = { lhs = "]q", desc = "move to previous changed file" },
            select_prev_entry = { lhs = "[q", desc = "move to next changed file" },
            select_first_entry = { lhs = "[Q", desc = "move to first changed file" },
            select_last_entry = { lhs = "]Q", desc = "move to last changed file" },
            close_review_tab = { lhs = "<C-c>", desc = "close review tab" },
            toggle_viewed = { lhs = "<leader><space>", desc = "toggle viewer viewed state" },
            goto_file = { lhs = "gf", desc = "go to file" },
          },
          file_panel = {
            submit_review = { lhs = "<leader>vs", desc = "submit review" },
            discard_review = { lhs = "<leader>vd", desc = "discard review" },
            next_entry = { lhs = "j", desc = "move to next changed file" },
            prev_entry = { lhs = "k", desc = "move to previous changed file" },
            select_entry = { lhs = "<cr>", desc = "show selected changed file diffs" },
            refresh_files = { lhs = "R", desc = "refresh changed files panel" },
            focus_files = { lhs = "<leader>e", desc = "move focus to changed file panel" },
            toggle_files = { lhs = "<leader>b", desc = "hide/show changed files panel" },
            select_next_entry = { lhs = "]q", desc = "move to previous changed file" },
            select_prev_entry = { lhs = "[q", desc = "move to next changed file" },
            select_first_entry = { lhs = "[Q", desc = "move to first changed file" },
            select_last_entry = { lhs = "]Q", desc = "move to last changed file" },
            close_review_tab = { lhs = "<C-c>", desc = "close review tab" },
            toggle_viewed = { lhs = "<leader><space>", desc = "toggle viewer viewed state" },
          },
        },
      })
      require("octo.commands").show_pr_diff = show_pr_diff_in_delta
      vim.api.nvim_create_autocmd("BufEnter", {
        group = vim.api.nvim_create_augroup("octo_follow_review_file", { clear = true }),
        callback = follow_review_file,
      })
    end,
    keys = {
      { "<leader>ga", "<cmd>Octo actions<cr>", desc = "actions" },
      { "<leader>op", "<cmd>Octo pr<cr>", desc = "[o]cto [p]r for branch" },
      {
        "<leader>rc",
        "<cmd>Octo pr create draft<cr>",
        desc = "[c]reate a pr in a draft state",
      },
      {
        "<leader>rr",
        "<cmd>Octo search user-review-requested:@me review:required<cr>",
        desc = "open my review [r]equests",
      },
      {
        "<leader>rw",
        "<cmd>Octo search is:pr is:open -author:@me reviewed-by:@me review:required sort:updated-desc<cr>",
        desc = "open PRs I'm [w]orking",
      },
      {
        "<leader>rC",
        "<cmd>Octo search is:pr is:open -author:@me commenter:@me<cr>",
        desc = "open PRs I've [C]ommented on",
      },
      {
        "<leader>rm",
        "<cmd>Octo search is:pr is:open author:@me<cr>",
        desc = "open [m]y PRs",
      },
      {
        "<leader>rn",
        "<cmd>Octo pr search review:none is:open review-requested:@me<cr>",
        desc = "open PRs in [n]eed of review",
      },
      { "<leader>ph", "<cmd>Octo pr checks<cr>", desc = "Show PR c[h]ecks" },
    },
  },
  {
    "folke/which-key.nvim",
    opts = {
      spec = {
        ["<leader>o"] = { name = "+Github" },
      },
    },
  },
}
