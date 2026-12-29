`api/main.py` takes two lines from public repos; the rest of the fixture is written for NEAT's tests.

- `Mount("/admin/", ADMIN)` and `ADMIN = create_admin(...)`: sinisaos/headless-forum-fastapi (https://github.com/sinisaos/headless-forum-fastapi, commit e26db8519e68d94a38449320a364a3d91aae4d4f, `main.py`). MIT, Copyright (c) 2020 sinisaos.
- `Mount("/tiles", app=StaticFiles(directory="tiles"), name="tiles")`: heyloft/maraudersmap-tiles (https://github.com/heyloft/maraudersmap-tiles, commit b666b29a47bc7d0655719ab53e7c161986f83ea9, `main.py`). Apache-2.0; its LICENSE names no copyright holder beyond the heyloft/maraudersmap-tiles authors.
