.DEFAULT_GOAL := help

ROOT := $(CURDIR)
DESKTOP_ENTRY := $(ROOT)/apps/desktop/main.mjs
SHELL_DIST := $(ROOT)/apps/shell/dist
SHELL_VITE_CACHE := $(ROOT)/apps/shell/node_modules/.vite

.PHONY: help fresh fresh-deps dev stop clean-shell build-shell browser status check

help:
	@echo "OfficeDex local targets:"
	@echo "  make fresh       - Stop existing dev desktop of this repo, clean shell dist/.vite cache, rebuild shell, and launch latest OfficeDex"
	@echo "  make fresh-deps  - Same as 'make fresh', plus 'npm ci' first"
	@echo "  make dev         - Alias of 'make fresh'"
	@echo "  make stop        - Gracefully stop only the Electron dev instance launched from this repo"
	@echo "  make status      - Show current git commit, shell dist build time, and running dev desktop PID (if any)"
	@echo "  make clean-shell - Remove apps/shell/dist and Vite cache"
	@echo "  make build-shell - Rebuild apps/shell/dist"
	@echo "  make browser     - Run browser-only Vite dev server (127.0.0.1:3100)"
	@echo "  make check       - Run typecheck, test:shell, and verify-shell-styles"

status:
	@echo "Repo:       $(ROOT)"
	@echo "Commit:     $$(git rev-parse --short HEAD 2>/dev/null || echo unknown) ($$(git branch --show-current 2>/dev/null || echo detached))"
	@if [ -d "$(SHELL_DIST)" ]; then \
		echo "Shell dist: $$(stat -f '%Sm' -t '%Y-%m-%d %H:%M:%S' "$(SHELL_DIST)" 2>/dev/null || date -r "$(SHELL_DIST)" '+%Y-%m-%d %H:%M:%S')"; \
	else \
		echo "Shell dist: (not built)"; \
	fi
	@PIDS=$$(ps -eo pid=,command= | awk -v entry="$(DESKTOP_ENTRY)" 'index($$0, entry) > 0 && $$0 !~ /awk/ { print $$1 }'); \
	if [ -n "$$PIDS" ]; then \
		echo "Desktop:    RUNNING (PID: $$PIDS)"; \
		ps -p "$$(echo $$PIDS | tr ' ' ',')" -o pid=,lstart=,command=; \
	else \
		echo "Desktop:    not running"; \
	fi

stop:
	@PIDS=$$(ps -eo pid=,command= | awk -v entry="$(DESKTOP_ENTRY)" 'index($$0, entry) > 0 && $$0 !~ /awk/ { print $$1 }'); \
	if [ -z "$$PIDS" ]; then \
		echo "No running OfficeDex desktop instance for $(DESKTOP_ENTRY)."; \
		exit 0; \
	fi; \
	echo "Stopping OfficeDex desktop PID(s): $$PIDS"; \
	for pid in $$PIDS; do kill -TERM "$$pid" 2>/dev/null || true; done; \
	for i in 1 2 3 4 5 6 7 8 9 10; do \
		ALIVE=""; \
		for pid in $$PIDS; do \
			if kill -0 "$$pid" 2>/dev/null; then ALIVE="$$ALIVE $$pid"; fi; \
		done; \
		if [ -z "$$ALIVE" ]; then \
			echo "OfficeDex desktop stopped cleanly."; \
			exit 0; \
		fi; \
		sleep 0.5; \
	done; \
	echo "Error: OfficeDex desktop PID(s)$$ALIVE did not exit after 5s; quit it manually (Cmd+Q) and retry." >&2; \
	exit 1

clean-shell:
	rm -rf "$(SHELL_DIST)" "$(SHELL_VITE_CACHE)"

build-shell:
	npm run build:shell

fresh: stop clean-shell build-shell
	@echo "Launching OfficeDex from $$(git rev-parse --short HEAD 2>/dev/null || echo working-tree)..."
	node dev-desktop.mjs

fresh-deps: stop
	npm ci
	$(MAKE) clean-shell build-shell
	@echo "Launching OfficeDex from $$(git rev-parse --short HEAD 2>/dev/null || echo working-tree)..."
	node dev-desktop.mjs

dev: fresh

browser:
	npm run dev:browser

check:
	npm run typecheck && npm run test:shell && node scripts/verify-shell-styles.mjs
