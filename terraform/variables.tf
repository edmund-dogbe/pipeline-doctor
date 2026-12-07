variable "region" {
  type    = string
  default = "us-east-1"
}

variable "project_name" {
  type    = string
  default = "pipeline-doctor"
}

variable "instance_type" {
  type    = string
  default = "t4g.small" # ARM (Graviton): ~20% cheaper than t3.small
}
