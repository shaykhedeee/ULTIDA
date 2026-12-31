-- Preserve the current allowlist and add the MIME used for signed DXF source uploads.
update storage.buckets
set allowed_mime_types = array_append(allowed_mime_types, 'application/dxf')
where id = 'project-assets'
  and allowed_mime_types is not null
  and not ('application/dxf' = any(allowed_mime_types));
