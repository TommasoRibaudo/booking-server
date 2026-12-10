##############################################################################
# Property admin Lambda: `npm run property` (booking-api/scripts/property.js)
#
# Onboards a new Smoobu listing as a home, links a re-added listing to its old
# home, and lists a client's homes (docs/multi-client/listing-lifecycle-plan.md,
# 2.5). RDS is private, so like the migration runner this runs in the VPC and
# is invoked by hand; it has no trigger and no schedule.
#
# Code comes from CI (the booking-api package, same as the workers). Additions
# only: no existing resource changes.
##############################################################################

data "archive_file" "property_admin_placeholder" {
  type        = "zip"
  source_dir  = "${path.module}/lambda/property_admin"
  output_path = "${path.module}/lambda/property_admin.zip"
}

resource "aws_cloudwatch_log_group" "property_admin" {
  name              = "/aws/lambda/${var.project}-${var.environment}-property-admin"
  retention_in_days = local.cloudwatch_log_retention_days

  tags = {
    Name = "${var.project}-${var.environment}-property-admin-logs"
  }
}

resource "aws_lambda_function" "property_admin" {
  function_name = "${var.project}-${var.environment}-property-admin"
  description   = "Staff command: onboard or link Smoobu listings as homes (npm run property)."

  runtime       = "nodejs22.x"
  handler       = "propertyAdminHandler.handler"
  architectures = ["arm64"]

  role = aws_iam_role.lambda_exec.arn

  filename         = data.archive_file.property_admin_placeholder.output_path
  source_code_hash = data.archive_file.property_admin_placeholder.output_base64sha256

  # Terraform owns the configuration, CI the code (see the migration Lambda).
  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }

  memory_size = 512
  timeout     = 60

  # One command at a time; the database constraints guard the rest.
  reserved_concurrent_executions = 1

  vpc_config {
    subnet_ids         = aws_subnet.private[*].id
    security_group_ids = [aws_security_group.lambda.id]
  }

  environment {
    variables = local.lambda_common_env
  }

  depends_on = [
    aws_cloudwatch_log_group.property_admin,
    aws_iam_role_policy_attachment.lambda_basic_execution,
    aws_iam_role_policy_attachment.lambda_vpc_access,
  ]

  tags = {
    Name = "${var.project}-${var.environment}-property-admin"
  }
}

output "property_admin_lambda_name" {
  description = "Name of the property admin command Lambda (npm run property)."
  value       = aws_lambda_function.property_admin.function_name
}
