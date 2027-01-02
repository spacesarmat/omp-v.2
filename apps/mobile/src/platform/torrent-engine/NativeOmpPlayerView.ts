import type { HostComponent, ViewProps } from 'react-native';
import codegenNativeComponent from 'react-native/Libraries/Utilities/codegenNativeComponent';

export interface NativeProps extends ViewProps {
  active?: boolean;
}

export default codegenNativeComponent<NativeProps>('OmpPlayerView') as HostComponent<NativeProps>;
