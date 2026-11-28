.PHONY: build dev clean

# build: production build of the SPA into dist/
build:
	npm ci --no-audit --no-fund
	npm run build

# dev: start the Vite dev server
dev:
	npm run dev

# clean: remove build artifacts
clean:
	rm -rf dist
