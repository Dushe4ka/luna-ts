// Однократная доставка после выхода Desktop. Не открывает окно, не держит таймер.
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

static void deliver(UNUserNotificationCenter *center, NSString *body) {
    UNMutableNotificationContent *content = [UNMutableNotificationContent new];
    content.title = @"Luna";
    content.body = body;
    UNNotificationRequest *request =
        [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString
                                            content:content
                                            trigger:nil];
    [center addNotificationRequest:request withCompletionHandler:^(NSError *error) {
        exit(error ? EXIT_FAILURE : EXIT_SUCCESS);
    }];
}

int main(void) {
    @autoreleasepool {
        if (![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"dev.luna.desktop"])
            return EXIT_FAILURE;
        NSData *data = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
        NSString *body = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        if (!body.length) return EXIT_FAILURE;
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            if (settings.authorizationStatus == UNAuthorizationStatusNotDetermined) {
                [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                                      completionHandler:^(BOOL granted, NSError *error) {
                    if (!granted || error) exit(EXIT_FAILURE);
                    deliver(center, body);
                }];
            } else if (settings.authorizationStatus == UNAuthorizationStatusDenied) {
                exit(EXIT_FAILURE);
            } else {
                deliver(center, body);
            }
        }];
        dispatch_main();
    }
}
