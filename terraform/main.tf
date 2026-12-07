data "aws_caller_identity" "current" {}

data "aws_vpc" "default" {
  default = true
}

# Latest Ubuntu 24.04 LTS for ARM, published by Canonical
data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]
  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-arm64-server-*"]
  }
}

# ---------- Security group: web only, no SSH ----------
resource "aws_security_group" "doctor" {
  name        = "${var.project_name}-sg"
  description = "HTTP and HTTPS only. No SSH: admin access is via SSM."
  vpc_id      = data.aws_vpc.default.id

  ingress {
    description = "HTTP (Lets Encrypt challenge + redirect)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    description = "HTTPS (GitHub webhooks + Telegram approval links)"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  egress {
    description = "Outbound: GitHub API, Anthropic API, Telegram, packages"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# ---------- S3 bucket for nightly database backups ----------
resource "aws_s3_bucket" "backups" {
  bucket        = "${var.project_name}-backups-${data.aws_caller_identity.current.account_id}"
  force_destroy = false # destroy fails while backups exist: empty the bucket by hand first
}

resource "aws_s3_bucket_public_access_block" "backups" {
  bucket                  = aws_s3_bucket.backups.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_lifecycle_configuration" "backups" {
  bucket = aws_s3_bucket.backups.id
  rule {
    id     = "expire-after-30-days"
    status = "Enabled"
    filter {}
    expiration {
      days = 30
    }
  }
}

# ---------- IAM role: SSM access + write/restore backups ----------
data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "doctor" {
  name               = "${var.project_name}-ec2-role"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.doctor.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "backups" {
  statement {
    sid       = "WriteAndRestoreBackups"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.backups.arn}/*"]
  }

  statement {
    sid       = "ListBackups"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.backups.arn]
  }
}

resource "aws_iam_role_policy" "backups" {
  name   = "backups-read-write"
  role   = aws_iam_role.doctor.id
  policy = data.aws_iam_policy_document.backups.json
}

resource "aws_iam_instance_profile" "doctor" {
  name = "${var.project_name}-profile"
  role = aws_iam_role.doctor.name
}

# ---------- The server ----------
resource "aws_instance" "doctor" {
  ami                    = data.aws_ami.ubuntu.id
  instance_type          = var.instance_type
  vpc_security_group_ids = [aws_security_group.doctor.id]
  iam_instance_profile   = aws_iam_instance_profile.doctor.name

  root_block_device {
    volume_size = 20
    volume_type = "gp3"
    encrypted   = true
  }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required" # IMDSv2
  }

  user_data                   = file("${path.module}/user_data.sh")
  user_data_replace_on_change = false # editing user_data.sh stops/starts the server instead of rebuilding it (disk is kept)

  tags = {
    Name = var.project_name
  }

  lifecycle {
    ignore_changes = [ami] # don't replace the server when Ubuntu publishes a new AMI
  }
}

resource "aws_eip" "doctor" {
  instance = aws_instance.doctor.id
  domain   = "vpc"
  tags = {
    Name = "${var.project_name}-eip"
  }
}

# ---------- Auto-recover if the host hardware fails ----------
resource "aws_cloudwatch_metric_alarm" "recover" {
  alarm_name          = "${var.project_name}-auto-recover"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed_System"
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  dimensions = {
    InstanceId = aws_instance.doctor.id
  }
  alarm_actions = ["arn:aws:automate:${var.region}:ec2:recover"]
}
