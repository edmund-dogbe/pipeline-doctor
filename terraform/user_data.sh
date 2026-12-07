#!/bin/bash
set -euxo pipefail

# Docker Engine + Compose plugin
apt-get update -y
curl -fsSL https://get.docker.com | sh
usermod -aG docker ubuntu

# AWS CLI (for S3 backups)
snap install aws-cli --classic

# 2 GB swap: n8n + Postgres on 2 GB RAM can spike
fallocate -l 2G /swapfile
chmod 600 /swapfile
mkswap /swapfile
swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab

# App folder
mkdir -p /opt/pipeline-doctor
chown ubuntu:ubuntu /opt/pipeline-doctor
