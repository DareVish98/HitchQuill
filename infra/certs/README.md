# Extra CA certificates

Empty in this repository. If your control plane or the services task pods call
sit behind a private certificate authority, put its PEM certificate here before
building the images. Every file in this folder is copied to
`/usr/local/share/hitchquill/` in the control-plane and worker-tools images; set
`HITCHQUILL_REMOTE_TASKS_EXTRA_CA_FILE` to the copied file's path.
