##############################################################################
# Smoobu listing sync alerts (docs/multi-client/listing-lifecycle-plan.md)
#
# Clients take a home off the market by deleting its listing in Smoobu, and
# bring it back by adding it again. The booking API follows on its own
# (booking-api/src/propertySync.ts); these alarms tell staff when it did, and
# when it needs a person:
#
#   listing_removed            a home went off the website (deleted in Smoobu)
#   removed_with_bookings      ... and website guests are still booked on it;
#                              Smoobu dropped their bookings when it was deleted
#   listing_relinked           a re-added listing was matched to its old home
#   listing_restored           a missing listing came back under its old id
#   unmapped_apartment         a Smoobu listing that matches no home; it stays
#                              offline until it is onboarded or linked
#   sync_skipped               Smoobu's list didn't look like the client's
#                              account, so nothing was changed
#
# The sync runs in the booking API (searches, calendar) and in the watchdog,
# so the filters cover the same log groups as the availability alerts.
# Additions only: no existing resource changes.
##############################################################################

locals {
  listing_sync_alert_events = {
    listing_removed = {
      event       = "property_sync_listing_removed"
      metric_name = "PropertySyncListingRemoved"
      description = "A listing was deleted in Smoobu; its home is no longer bookable on the website."
    }
    removed_with_bookings = {
      event       = "property_sync_removed_with_bookings"
      metric_name = "PropertySyncRemovedWithBookings"
      description = "A listing with upcoming website stays was deleted in Smoobu. Smoobu no longer shows those bookings: re-enter or move the guests in the log entry."
    }
    listing_relinked = {
      event       = "property_sync_listing_relinked"
      metric_name = "PropertySyncListingRelinked"
      description = "A listing re-added in Smoobu was linked back to its home, which is bookable again. If it belongs to a group in Smoobu, redo the group link."
    }
    listing_restored = {
      event       = "property_sync_listing_restored"
      metric_name = "PropertySyncListingRestored"
      description = "A listing missing from Smoobu is back under its old id; its home is bookable again."
    }
    unmapped_apartment = {
      event       = "property_sync_unmapped_apartment"
      metric_name = "PropertySyncUnmappedApartment"
      description = "A Smoobu listing matches no home on the website. It stays offline until it is onboarded or linked to a home."
    }
    sync_skipped = {
      event       = "property_sync_skipped"
      metric_name = "PropertySyncSkipped"
      description = "Smoobu's apartment list didn't contain any of the client's live homes, so the listing sync changed nothing. Check the Smoobu account and API key."
    }
  }

  listing_sync_alert_filters = {
    for pair in setproduct(keys(local.listing_sync_alert_events), keys(local.availability_alert_log_groups)) :
    "${pair[0]}-${pair[1]}" => {
      event       = local.listing_sync_alert_events[pair[0]].event
      metric_name = local.listing_sync_alert_events[pair[0]].metric_name
      log_group   = local.availability_alert_log_groups[pair[1]]
    }
  }
}

resource "aws_cloudwatch_log_metric_filter" "listing_sync_alerts" {
  for_each = local.listing_sync_alert_filters

  name           = "${var.project}-${var.environment}-listing-sync-${each.key}"
  log_group_name = each.value.log_group
  pattern        = "{ $.eventType = \"${each.value.event}\" }"

  metric_transformation {
    namespace     = local.booking_metric_namespace
    name          = each.value.metric_name
    value         = "1"
    unit          = "Count"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "listing_sync_alerts" {
  for_each = local.listing_sync_alert_events

  alarm_name          = "${var.project}-${var.environment}-listing-sync-${each.key}"
  alarm_description   = "${each.value.description} Details (home, Smoobu ids, guests) are in the log entry with eventType ${each.value.event}."
  namespace           = local.booking_metric_namespace
  metric_name         = each.value.metric_name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  alarm_actions = local.cloudwatch_alarm_actions

  depends_on = [aws_cloudwatch_log_metric_filter.listing_sync_alerts]

  tags = {
    Name = "${var.project}-${var.environment}-listing-sync-${each.key}"
  }
}
