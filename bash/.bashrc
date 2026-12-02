# Start SSH agent if not running
if [ -z "$SSH_AUTH_SOCK" ]; then
    eval "$(ssh-agent -s)" > /dev/null
    ssh-add ~/.ssh/id_ed25519 2>/dev/null
fi

if [ -r ~/.aliases ]; then
    source ~/.aliases
fi

if [ -r ~/.env ]; then
    source ~/.env
fi

[ -f /home/linuxbrew/.linuxbrew/bin/brew ] && eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"

eval "$(starship init bash)"

eval "$(zoxide init --cmd=cd bash)"

# [[ -r "/usr/local/etc/profile.d/bash_completion.sh" ]] && . "/usr/local/etc/profile.d/bash_completion.sh"

# Resolve Node versions only when needed, not for every terminal or pane.
if [ -s "$NVM_DIR/nvm.sh" ]; then
    _load_nvm() {
        unset -f nvm node npm npx corepack _complete_nvm _load_nvm
        . "$NVM_DIR/nvm.sh" || return
        [ ! -s "$NVM_DIR/bash_completion" ] || . "$NVM_DIR/bash_completion"
        # Keep Vite+ ahead of NVM, matching the startup order below.
        if [ -r "$HOME/.config/vite-plus/env" ]; then
            . "$HOME/.config/vite-plus/env"
        fi
    }
    nvm() { _load_nvm && nvm "$@"; }
    node() { _load_nvm && node "$@"; }
    npm() { _load_nvm && npm "$@"; }
    npx() { _load_nvm && npx "$@"; }
    corepack() { _load_nvm && corepack "$@"; }
    _complete_nvm() { _load_nvm && __nvm; }
    complete -o default -F _complete_nvm nvm
fi

# Eternal bash history.
# ---------------------
# Undocumented feature which sets the size to "unlimited".
# http://stackoverflow.com/questions/9457233/unlimited-bash-history
export HISTFILESIZE=
export HISTSIZE=
export HISTTIMEFORMAT="[%F %T] "
# Change the file location because certain bash sessions truncate .bash_history file upon close.
# http://superuser.com/questions/575479/bash-history-truncated-to-500-lines-on-each-login
export HISTFILE=~/.bash_eternal_history
# Force prompt to write history after every command.
# http://superuser.com/questions/20900/bash-history-loss
PROMPT_COMMAND="history -a; $PROMPT_COMMAND"

[ -f ~/.fzf.bash ] && source ~/.fzf.bash
export PATH="$HOME/.local/bin:$PATH"

export PATH="$HOME/.local/bin:$PATH"
[ -f ~/.config/op/plugins.sh ] && source ~/.config/op/plugins.sh

# Vite+ bin (https://viteplus.dev)
if [ -r "$HOME/.config/vite-plus/env" ]; then
    . "$HOME/.config/vite-plus/env"
fi
