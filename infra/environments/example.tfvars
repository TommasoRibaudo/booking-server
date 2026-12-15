# environments/example.tfvars
# Copy this file to dev.tfvars / staging.tfvars / prod.tfvars and fill in values.
# .tfvars files are gitignored — never commit them.
#
# Apply: terraform apply -var-file=environments/<env>.tfvars

environment = "dev" # dev | staging | prod
aws_region  = "us-east-1"

# Networking
vpc_cidr             = "10.0.0.0/16"
availability_zones   = ["us-east-1a", "us-east-1b"]
public_subnet_cidrs  = ["10.0.1.0/24", "10.0.2.0/24"]
private_subnet_cidrs = ["10.0.11.0/24", "10.0.12.0/24"]

# Domain
domain_name   = "example.com"
api_subdomain = "api"

# Frontend S3 + CloudFront hosting (opt-in)
frontend_static_hosting_enabled = false

# Booking API Lambda
booking_api_lambda_memory_mb       = 256
booking_api_lambda_timeout_seconds = 30
booking_api_log_level              = "debug" # debug | info | warn | error
booking_api_allowed_origins        = "http://localhost:3000"

# RDS PostgreSQL
db_instance_class           = "db.t4g.micro"
db_allocated_storage_gb     = 20
db_max_allocated_storage_gb = 50
db_name                     = "kalawala_booking"
db_multi_az                 = false
db_backup_retention_days    = 1

# SES transactional email
ses_domain_name = "example.com"
ses_from_email  = "reservations@example.com"

# CloudWatch alerting
cloudwatch_alert_email_addresses = []
cloudwatch_alarm_actions_enabled = false

# WAF
waf_rate_limit_per_5min = 1000

# Secrets Manager name prefixes
smoobu_secret_name     = "kalawala/dev/smoobu"
paypal_secret_name     = "kalawala/dev/paypal"
db_secret_name         = "kalawala/dev/db"
webhook_secret_name    = "kalawala/dev/webhooks"
encryption_secret_name = "kalawala/dev/encryption"

# Clients besides Kalawala (clients.tf). Listing one here creates its secret
# entry (fill it by hand), its SES identity (add the DNS records from the
# client_ses_dns_records output at its DNS host) and its receipt-upload CORS.
# The API serves it only once it is also in booking_api_enabled_clients.
# extra_clients = {
#   jaco = {
#     allowed_origins = ["https://www.jacovacation.com", "https://jacovacation.com", "https://jaco-staging.reservaskalawala.com", "http://localhost:4321"]
#     ses_domain      = "jacovacation.com"
#     ses_from_email  = "reservas@jacovacation.com"
#   }
# }
# booking_api_enabled_clients = "" # "jaco" to switch Jaco on
