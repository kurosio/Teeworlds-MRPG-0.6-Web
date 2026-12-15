# Installing map templates

Templates are provisioned by an administrator outside the editor. The editor's template panel is read-only: it lists, previews and applies templates.

Create one directory per template under the shared data volume:

```text
data/templates/<id>/
├── manifest.json
├── source.map
└── thumb.png       # optional PNG preview
```

`<id>` must match `^[a-z0-9][a-z0-9_-]{0,40}$`. The folder name and manifest `id` must be identical. Example manifest:

```json
{
  "id": "autumn_forest",
  "name": "Autumn forest",
  "description": "Warm foliage and a soft ambient backdrop",
  "sourceSha256": "<optional SHA-256 hex digest of source.map>"
}
```

`name` is required (maximum 80 characters); `description` is optional (maximum 500 characters). `source.map` must be a valid DDNet/Teeworlds map and is limited to 48 MiB. `thumb.png` is optional; when supplied, use a PNG image. The endpoint serves it through the authenticated thumbnail action rather than exposing the catalog files directly.

After installing or changing a directory, reload the editor. To migrate an existing installation, move each template directory from `data/map-templates/` into `data/templates/`; when the new directory does not exist, the API also attempts a one-time rename of the old catalog. Keep the catalog writable by the web process only as needed for this migration; normal template installation is an administrator filesystem operation.
