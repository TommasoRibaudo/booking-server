##############################################################################
# clients.tf — infrastructure for clients other than Kalawala
# (docs/multi-client/HANDOFF-phase3.md, step 4).
#
# Kalawala's settings stay where they are (its own variables, its own secret,
# its own SES identity). Each other client gets:
#   - its own Secrets Manager entry, <prefix><client id>, created empty and
#     filled in by hand (never in Terraform state or the repo);
#   - its own SES domain identity (DKIM and MAIL FROM). DNS records are output,
#     not created: Jaco's DNS is at Wix;
#   - its site origins added to the receipts bucket's CORS rule, because the
#     guest's browser uploads straight to the presigned URL.
#
# A client in var.extra_clients is only provisioned. The API serves it once it
# is also listed in var.booking_api_enabled_clients.
##############################################################################

variable "extra_clients" {
  description = <<-EOT
    Clients besides Kalawala, keyed by client id (the clients.id in the database
    and the /api/c/<id>/ path). For each:
      allowed_origins  the site origins whose browsers upload deposit receipts
      ses_domain       the domain the client's emails are sent from
      ses_from_email   the From address; must be on ses_domain
  EOT
  type = map(object({
    allowed_origins = list(string)
    ses_domain      = string
    ses_from_email  = string
  }))
  default = {}

  validation {
    condition = alltrue([
      for id, client in var.extra_clients :
      can(regex("^[a-z][a-z0-9-]{1,39}$", id)) && id != "kalawala" && endswith(client.ses_from_email, "@${client.ses_domain}")
    ])
    error_message = "Client ids are lowercase (as in the clients table), never 'kalawala', and ses_from_email must be on ses_domain."
  }
}

variable "booking_api_enabled_clients" {
  description = "Comma-separated ids of the extra clients the API serves (BOOKING_API_ENABLED_CLIENTS). Empty: Kalawala only."
  type        = string
  default     = ""
}

locals {
  client_secrets_id_prefix = "booking-server/${var.environment}/client/"

  extra_client_origins = distinct(flatten([for client in values(var.extra_clients) : client.allowed_origins]))
  extra_client_from    = [for client in values(var.extra_clients) : client.ses_from_email]

  # Added to every Lambda's environment through local.lambda_common_env.
  client_lambda_env = {
    BOOKING_API_ENABLED_CLIENTS          = var.booking_api_enabled_clients
    BOOKING_API_CLIENT_SECRETS_ID_PREFIX = local.client_secrets_id_prefix
  }
}

# The entry only. Its value (Smoobu, Tilopay and portal secrets) is set by hand:
#   aws secretsmanager put-secret-value --secret-id booking-server/prod/client/jaco --secret-string file://jaco.json
resource "aws_secretsmanager_secret" "client" {
  for_each = var.extra_clients

  name        = "${local.client_secrets_id_prefix}${each.key}"
  description = "Booking API secrets for client '${each.key}'. Filled in by hand; see docs/multi-client/HANDOFF-phase3.md section 5."

  tags = {
    Name   = "${var.project}-${var.environment}-client-${each.key}"
    Client = each.key
  }
}

data "aws_iam_policy_document" "lambda_client_secrets_read" {
  statement {
    sid       = "ReadClientSecrets"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"]
    resources = ["arn:aws:secretsmanager:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:secret:${local.client_secrets_id_prefix}*"]
  }
}

resource "aws_iam_policy" "lambda_client_secrets_read" {
  name        = "${var.project}-${var.environment}-lambda-client-secrets-read"
  description = "Lets the booking Lambdas read other clients' secret entries, and nothing else."
  policy      = data.aws_iam_policy_document.lambda_client_secrets_read.json
}

resource "aws_iam_role_policy_attachment" "lambda_client_secrets_read" {
  role       = aws_iam_role.lambda_exec.name
  policy_arn = aws_iam_policy.lambda_client_secrets_read.arn
}

resource "aws_ses_domain_identity" "client" {
  for_each = var.extra_clients
  domain   = each.value.ses_domain
}

resource "aws_ses_domain_dkim" "client" {
  for_each = var.extra_clients
  domain   = aws_ses_domain_identity.client[each.key].domain
}

resource "aws_ses_domain_mail_from" "client" {
  for_each = var.extra_clients

  domain                 = aws_ses_domain_identity.client[each.key].domain
  mail_from_domain       = "mail.${each.value.ses_domain}"
  behavior_on_mx_failure = "UseDefaultValue"
}

# The DNS records to add at the client's DNS host before its emails can go out.
output "client_ses_dns_records" {
  description = "Per client: the TXT, DKIM CNAME, MX and SPF records that verify its SES sending domain."
  value = {
    for id, client in var.extra_clients : id => concat(
      [{ type = "TXT", name = "_amazonses.${client.ses_domain}", value = aws_ses_domain_identity.client[id].verification_token }],
      [for token in aws_ses_domain_dkim.client[id].dkim_tokens : {
        type  = "CNAME"
        name  = "${token}._domainkey.${client.ses_domain}"
        value = "${token}.dkim.amazonses.com"
      }],
      [
        { type = "MX", name = "mail.${client.ses_domain}", value = "10 feedback-smtp.${var.aws_region}.amazonses.com" },
        { type = "TXT", name = "mail.${client.ses_domain}", value = "v=spf1 include:amazonses.com -all" },
      ]
    )
  }
}
