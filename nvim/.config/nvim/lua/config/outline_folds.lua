local M = {}

-- Calls whose callback is a test's implementation. Their titles stay visible; describe
-- blocks and hooks (beforeEach, ...) stay open because they carry context and setup.
local test_calls = { it = true, test = true, fit = true, xit = true, xtest = true }

local callback_types = { arrow_function = true, function_expression = true, ["function"] = true }

local test_languages = { javascript = true, typescript = true, tsx = true }

-- `it`, `it.only`, `test.concurrent.each(table)` and `it.each`table`` all start at `it`/`test`.
local function callee_root(node)
  while node and node:type() ~= "identifier" do
    node = node:field("function")[1] or node:field("object")[1]
  end
  return node
end

-- 1-based line ranges from each test callback's first line to the end of its call, so a
-- title spread over several lines stays visible above the fold.
local function test_body_ranges(buf)
  local parser = vim.treesitter.get_parser(buf, nil, { error = false })
  if not parser or not test_languages[parser:lang()] then
    return nil, "Test outline needs a JavaScript or TypeScript buffer"
  end
  local root = parser:parse()[1]:root()
  local query = vim.treesitter.query.parse(parser:lang(), "(call_expression arguments: (arguments) @args) @call")
  local ranges = {}
  for _, match in query:iter_matches(root, buf, 0, -1) do
    local call, args
    for id, nodes in pairs(match) do
      if query.captures[id] == "call" then
        call = nodes[1]
      else
        args = nodes[1]
      end
    end
    local callee = callee_root(call:field("function")[1])
    if callee and test_calls[vim.treesitter.get_node_text(callee, buf)] then
      for arg in args:iter_children() do
        if callback_types[arg:type()] then
          local first = arg:start() + 1
          local last = select(3, call:range()) + 1
          if last > first then
            table.insert(ranges, { first, last })
          end
          break
        end
      end
    end
  end
  return ranges, "No tests found"
end

-- 1-based line ranges over every function body, for any language whose
-- nvim-treesitter-textobjects queries mark @function.outer. Each fold starts on the
-- token before the body ({, :, =>, a closing paren), so the signature's last line
-- heads the fold and its earlier lines stay visible.
local function function_body_ranges(buf)
  local parser = vim.treesitter.get_parser(buf, nil, { error = false })
  local query = parser and vim.treesitter.query.get(parser:lang(), "textobjects")
  if not query then
    return nil, "Function outline needs a language with Treesitter textobjects"
  end
  local ranges, seen = {}, {}
  for id, node in query:iter_captures(parser:parse()[1]:root(), buf, 0, -1) do
    local body = query.captures[id] == "function.outer" and node:field("body")[1]
    if body and not seen[node:id()] then
      seen[node:id()] = true
      local first = (body:prev_sibling() or node):start() + 1
      local last = select(3, node:range()) + 1
      if last > first then
        table.insert(ranges, { first, last })
      end
    end
  end
  return ranges, "No functions found"
end

local outlines = { tests = test_body_ranges, functions = function_body_ranges }

-- Folds the ranges the named outline collects in the current window, or restores the
-- previous folds when that outline is still showing for this buffer.
function M.toggle(name)
  local buf = vim.api.nvim_get_current_buf()
  local saved = vim.w.outline_folds
  -- Anything that resets 'foldmethod' (Octo does on every review file switch) drops the
  -- outline's manual folds, so the saved state only describes this window while they last.
  if saved and saved.buf == buf and vim.wo.foldmethod == "manual" then
    vim.cmd("normal! zE")
    vim.wo.foldmethod = saved.foldmethod
    vim.w.outline_folds = nil
    if saved.name == name then
      return
    end
  end

  local ranges, message = outlines[name](buf)
  if not ranges then
    vim.notify(message, vim.log.levels.WARN)
    return
  end
  if #ranges == 0 then
    vim.notify(message, vim.log.levels.INFO)
    return
  end

  vim.w.outline_folds = { buf = buf, name = name, foldmethod = vim.wo.foldmethod }
  vim.wo.foldmethod = "manual"
  vim.cmd("normal! zE")
  -- A range touching a closed fold grows to cover it, so nested ranges fold innermost first.
  table.sort(ranges, function(a, b)
    return a[2] - a[1] < b[2] - b[1]
  end)
  for _, range in ipairs(ranges) do
    vim.cmd(("%d,%dfold"):format(range[1], range[2]))
  end
end

return M
