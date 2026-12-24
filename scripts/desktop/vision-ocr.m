// Optional macOS 14+ CPU worker. One PNG in, bounded TSV out. No Swift runtime or downloaded data.
#import <CoreML/CoreML.h>
#import <Foundation/Foundation.h>
#import <Vision/Vision.h>

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 5) return 2;
        NSURL *file = [NSURL fileURLWithPath:[NSString stringWithUTF8String:argv[1]]];
        int width = atoi(argv[3]), height = atoi(argv[4]);
        if (width < 1 || height < 1 || width > 4096 || height > 4096) return 2;
        VNRecognizeTextRequest *request = [VNRecognizeTextRequest new];
        request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        request.recognitionLanguages = [[NSString stringWithUTF8String:argv[2]]
                                        componentsSeparatedByString:@","];
        NSError *error = nil;
        NSDictionary *stages = [request supportedComputeStageDevicesAndReturnError:&error];
        if (!stages.count) return 3;
        for (NSString *stage in stages) {
            BOOL selected = NO;
            for (id device in stages[stage]) {
                if ([device isKindOfClass:MLCPUComputeDevice.class]) {
                    [request setComputeDevice:device forComputeStage:stage];
                    selected = YES;
                    break;
                }
            }
            if (!selected) return 4;
        }
        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithURL:file options:@{}];
        if (![handler performRequests:@[request] error:&error]) return 5;
        puts("level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext");
        unsigned line = 0;
        for (VNRecognizedTextObservation *observation in request.results) {
            VNRecognizedText *candidate = [observation topCandidates:1].firstObject;
            if (!candidate.string.length) continue;
            CGRect box = observation.boundingBox;
            int x = MAX(0, floor(CGRectGetMinX(box) * width));
            int y = MAX(0, floor((1 - CGRectGetMaxY(box)) * height));
            int w = MIN(width, ceil(CGRectGetMaxX(box) * width)) - x;
            int h = MIN(height, ceil((1 - CGRectGetMinY(box)) * height)) - y;
            if (w <= 0 || h <= 0) continue;
            NSString *text = [[candidate.string componentsSeparatedByCharactersInSet:
                              NSCharacterSet.controlCharacterSet] componentsJoinedByString:@" "];
            printf("5\t1\t1\t1\t%u\t1\t%d\t%d\t%d\t%d\t%.2f\t%s\n",
                   ++line, x, y, w, h, candidate.confidence * 100, text.UTF8String);
        }
    }
    return 0;
}
