output "public_ip" {
  value = aws_eip.doctor.public_ip
}

output "instance_id" {
  value = aws_instance.doctor.id
}

output "backup_bucket" {
  value = aws_s3_bucket.backups.bucket
}

output "connect" {
  value = "aws ssm start-session --target ${aws_instance.doctor.id} --region ${var.region}"
}
