.PHONY: typecheck e2e link

typecheck:
	bun run typecheck

e2e:
	bun run e2e

link:
	bun link
