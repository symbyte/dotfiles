.DEFAULT_GOAL := setup
ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
TARGET ?= $(HOME)
WINDOWS_HOME ?= auto
BREWFILE ?= $(ROOT)/homebrew/Brewfile
ANTI_SLOP := $(ROOT)/omp/.omp/agent/anti-slop
ANTI_SLOP_COMMIT := 63dbb09f73438e550a6991dc6d778f979ffbf183

.PHONY: all setup deps anti-slop link check capture-windows delete add

all: setup

setup: deps
	$(MAKE) --file="$(ROOT)/makefile" link

deps:
	@formulas="$$(brew bundle list --formula --file="$(BREWFILE)")" || exit $$?; \
	for formula in $$formulas; do \
		case "$$formula" in \
			*/*/*) brew trust --formula "$$formula" || exit $$? ;; \
		esac; \
	done
	brew bundle install --no-upgrade --file="$(BREWFILE)"
	bun install --frozen-lockfile --cwd "$(ROOT)/omp/.omp/agent/extensions/delta-diffs"
	bun install --frozen-lockfile --cwd "$(ROOT)/omp/.omp/agent/extensions/annotate-render"
	bun install --frozen-lockfile --cwd "$(ROOT)/omp/.omp/agent/react-effect-ban"
	bun install --frozen-lockfile --cwd "$(ROOT)/omp/.omp/agent/comment-policy"
	$(MAKE) --file="$(ROOT)/makefile" anti-slop

# The upstream rules are fetched at a pinned commit instead of committed here.
anti-slop:
	bun install --frozen-lockfile --cwd "$(ANTI_SLOP)"
	rm -rf "$(ANTI_SLOP)/plugin" && mkdir "$(ANTI_SLOP)/plugin"
	curl -fsSL "https://codeload.github.com/dmmulroy/anti-slop/tar.gz/$(ANTI_SLOP_COMMIT)" \
		| tar -xz -C "$(ANTI_SLOP)/plugin" --strip-components=5 --exclude='*/effect' \
			"anti-slop-$(ANTI_SLOP_COMMIT)/skills/install-anti-slop/assets/anti-slop"

link check capture-windows delete:
	python3 "$(ROOT)/scripts/setup.py" $@ --target "$(TARGET)" --windows-home "$(WINDOWS_HOME)"

add:
	"$(ROOT)/bin/add" $(ARGS)
